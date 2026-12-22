import { join } from "node:path";
import { monotonicFactory } from "ulid";
import {
  ASR_PRESETS,
  asrModelFamily,
  customAsrProtocolOf,
  dashscopeMultimodalGenerationUrl,
  normalizeAsrTranscriptionBaseUrl,
} from "../../../../shared/asr-presets.ts";
import { ASR_HTTP_TIMEOUT_MIN } from "../../../../shared/defaults.ts";
import type { CanonicalAsrResult } from "../../../domain/asr.ts";
import { amberError } from "../../../domain/errors.ts";
import type { AsrProviderProfile } from "../../../domain/provider-profile.ts";
import type {
  AsrProbeResult,
  AsrProviderCapabilities,
  AsrProviderDescriptor,
  AsrProviderFactory,
  AsrSyncProvider,
  AsrTranscribeInput,
  AsrTranscribeOptions,
} from "../../../ports/asr-provider.ts";
import type { FileStore } from "../../../ports/file-store.ts";
import type { OutboundHttpClient, OutboundResponse } from "../../../ports/outbound-http.ts";
import { childProcessEnv, type ProcessRunner } from "../../../ports/process-runner.ts";
import type { SecretStore } from "../../../ports/secret-store.ts";
import { multipartStream } from "../shared/multipart.ts";
import { base64ByteLength, DASHSCOPE_BASE64_MAX_BYTES, DASHSCOPE_CHUNK_MAX_BYTES, planDashscopeChunks } from "./chunk.ts";
import { canonicalFromDashscopeResponse, emptyDashscopeResult, mergeChunkResults } from "./dashscope-result.ts";
import { dashscopeNoSpeech, httpError, transportError, unsupportedOptionalParam } from "./errors.ts";
import { canonicalFromResponse } from "./result.ts";

export { canonicalFromResponse } from "./result.ts";
export { canonicalFromDashscopeResponse, emptyDashscopeResult, mergeChunkResults } from "./dashscope-result.ts";
export { dashscopeNoSpeech } from "./errors.ts";
export { dashscopeMultimodalGenerationUrl, normalizeAsrTranscriptionBaseUrl } from "../../../../shared/asr-presets.ts";
export { planDashscopeChunks } from "./chunk.ts";

export const CUSTOM_DESCRIPTOR: AsrProviderDescriptor = ASR_PRESETS.custom;

const MS_PER_MINUTE = 60_000;
const TIMEOUT_PER_AUDIO_MS = 1;
const PROBE_TIMEOUT_MS = 20_000;
const UPLOAD_PROGRESS_SHARE = 0.5;
/** Conservative prompt length: OpenAI documents about 224 tokens. */
const PROMPT_MAX_CHARS = 800;
const FFMPEG_TIMEOUT_MS = 120_000;

/**
 * Limits chosen so a self-hosted endpoint is usable; official OpenAI still refuses
 * oversized files with HTTP 413, which maps to `asr_failed.invalid_audio`.
 */
export const CUSTOM_CAPABILITIES: AsrProviderCapabilities & { delivery: "sync" } = {
  wordTimestamps: true,
  segmentTimestamps: true,
  terminologyBias: true,
  maxFileBytes: 1024 * 1024 * 1024,
  maxDurationSec: 12 * 3600,
  maxTerminologyEntries: 100,
  maxTerminologyTermChars: 50,
  maxTerminologyWords: 6,
  chunkingStrategy: "applicationManaged",
  delivery: "sync",
};

export interface CustomAsrProviderFactoryOptions {
  http: OutboundHttpClient;
  files: Pick<FileStore, "read" | "pathOf" | "writeAtomic" | "remove">;
  secrets: Pick<SecretStore, "reveal" | "revealVersioned">;
  runner?: ProcessRunner;
  binDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  newId?: () => string;
}

/**
 * Custom ASR: OpenAI-compatible `/audio/transcriptions`, or DashScope sync
 * multimodal-generation for TokenPlan / `qwen-audio-3.0-asr-flash`.
 */
export class CustomAsrProviderFactory implements AsrProviderFactory {
  readonly descriptor = CUSTOM_DESCRIPTOR;
  private readonly options: CustomAsrProviderFactoryOptions;

  constructor(options: CustomAsrProviderFactoryOptions) {
    this.options = options;
  }

  create(profile: AsrProviderProfile, modelId: string): AsrSyncProvider {
    return new CustomAsrProvider(profile, modelId, this.options);
  }

  async probe(profile: AsrProviderProfile, signal: AbortSignal): Promise<AsrProbeResult> {
    const protocol = customAsrProtocolOf(profile.providerConfig);
    const url = protocol === "dashscope_multimodal" ? dashscopeMultimodalGenerationUrl(baseUrlOf(profile)) : `${openaiBaseUrlOf(profile)}/models`;
    let response: OutboundResponse;
    let body: string;
    try {
      response = await this.options.http.request({
        url,
        method: protocol === "dashscope_multimodal" ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${apiKey(profile, this.options.secrets)}`,
          accept: "application/json",
          ...(protocol === "dashscope_multimodal" ? { "content-type": "application/json" } : {}),
        },
        ...(protocol === "dashscope_multimodal" ? { body: "{}" } : {}),
        signal,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      body = await response.text();
    } catch (error) {
      throw transportError(error, signal, false);
    }
    if (response.status === 404 || response.status === 405) {
      return {};
    }
    // A DashScope key that is accepted but sent an empty body answers 400, not 401.
    if (protocol === "dashscope_multimodal" && (response.status === 400 || response.status === 200)) {
      return {};
    }
    if (response.status !== 200) {
      throw httpError(response.status, body);
    }
    return {};
  }
}

class CustomAsrProvider implements AsrSyncProvider {
  readonly id = CUSTOM_DESCRIPTOR.provider;
  readonly capabilities = CUSTOM_CAPABILITIES;
  private readonly profile: AsrProviderProfile;
  private readonly modelId: string;
  private readonly options: CustomAsrProviderFactoryOptions;

  constructor(profile: AsrProviderProfile, modelId: string, options: CustomAsrProviderFactoryOptions) {
    const entry = profile.models.find((model) => model.modelId === modelId);
    const family = entry === undefined ? undefined : asrModelFamily(CUSTOM_DESCRIPTOR, entry);
    if (family === undefined) {
      throw amberError("asr_failed", "the model has no request family this adapter supports", { code: "asr_failed.model_unavailable" });
    }
    this.profile = profile;
    this.modelId = modelId;
    this.options = options;
  }

  async transcribe(input: AsrTranscribeInput, opts: AsrTranscribeOptions): Promise<CanonicalAsrResult> {
    if (customAsrProtocolOf(this.profile.providerConfig) === "dashscope_multimodal") {
      return this.transcribeDashscope(input, opts);
    }
    return this.transcribeOpenAi(input, opts);
  }

  private async transcribeOpenAi(input: AsrTranscribeInput, opts: AsrTranscribeOptions): Promise<CanonicalAsrResult> {
    const { signal, onProgress } = opts;
    const { audio } = input;
    const language = languageOf(input.language);
    const prompt = promptOf(input.terminology.map((entry) => entry.term));
    const timeoutMs = Math.max(ASR_HTTP_TIMEOUT_MIN * MS_PER_MINUTE, (audio.durationMs ?? 0) * TIMEOUT_PER_AUDIO_MS);
    const { plaintext: key, version } = revealVersioned(this.profile, this.options.secrets);
    opts.onRequestStart({ sentAt: this.options.now?.() ?? Date.now(), credential: version });

    const attempts: Array<ReadonlyArray<readonly [string, string]>> = [
      [
        ["model", this.modelId],
        ["response_format", "verbose_json"],
        ["timestamp_granularities[]", "segment"],
        ["timestamp_granularities[]", "word"],
        ...(language === undefined ? [] : [["language", language] as const]),
        ...(prompt === undefined ? [] : [["prompt", prompt] as const]),
      ],
      [
        ["model", this.modelId],
        ["response_format", "verbose_json"],
        ...(language === undefined ? [] : [["language", language] as const]),
        ...(prompt === undefined ? [] : [["prompt", prompt] as const]),
      ],
      [
        ["model", this.modelId],
        ["response_format", "json"],
        ...(language === undefined ? [] : [["language", language] as const]),
        ...(prompt === undefined ? [] : [["prompt", prompt] as const]),
      ],
    ];

    let lastStatus = 0;
    let lastBody = "";
    for (const [index, fields] of attempts.entries()) {
      const body = multipartStream(fields, {
        name: "file",
        filename: `audio${extensionOf(audio.mimeType)}`,
        contentType: audio.mimeType,
        sizeBytes: audio.sizeBytes,
        stream: withProgress(this.options.files.read(audio.storageRef), audio.sizeBytes, onProgress),
      });
      let response: OutboundResponse;
      let text: string;
      try {
        response = await this.options.http.request({
          url: `${openaiBaseUrlOf(this.profile)}/audio/transcriptions`,
          method: "POST",
          headers: { authorization: `Bearer ${key}`, accept: "application/json" },
          body,
          signal,
          timeoutMs,
        });
        text = await response.text();
      } catch (error) {
        throw transportError(error, signal, true);
      }
      if (response.status >= 200 && response.status < 300) {
        const result = canonicalFromResponse(text, { model: this.modelId, ...(audio.durationMs === undefined ? {} : { durationMs: audio.durationMs }) });
        onProgress?.(1);
        return result;
      }
      lastStatus = response.status;
      lastBody = text;
      const canFallback = index < attempts.length - 1 && unsupportedOptionalParam(response.status, text);
      if (!canFallback) {
        throw httpError(response.status, text);
      }
    }
    throw httpError(lastStatus, lastBody);
  }

  private async transcribeDashscope(input: AsrTranscribeInput, opts: AsrTranscribeOptions): Promise<CanonicalAsrResult> {
    const { signal, onProgress } = opts;
    const { audio } = input;
    const language = languageOf(input.language);
    const timeoutMs = Math.max(ASR_HTTP_TIMEOUT_MIN * MS_PER_MINUTE, (audio.durationMs ?? 0) * TIMEOUT_PER_AUDIO_MS);
    const { plaintext: key, version } = revealVersioned(this.profile, this.options.secrets);
    opts.onRequestStart({ sentAt: this.options.now?.() ?? Date.now(), credential: version });

    const chunks = await this.dashscopeChunks(audio, signal);
    const results: Array<{ offsetMs: number; result: CanonicalAsrResult }> = [];
    try {
      for (const [index, chunk] of chunks.entries()) {
        const payload = dashscopePayload(this.modelId, chunk.bytes, chunk.mimeType, language, chunk.sampleRate);
        let response: OutboundResponse;
        let text: string;
        try {
          response = await this.options.http.request({
            url: dashscopeMultimodalGenerationUrl(baseUrlOf(this.profile)),
            method: "POST",
            headers: {
              authorization: `Bearer ${key}`,
              accept: "application/json",
              "content-type": "application/json",
              "x-dashscope-sse": "disable",
            },
            body: payload,
            signal,
            timeoutMs,
          });
          text = await response.text();
        } catch (error) {
          throw transportError(error, signal, true);
        }
        const durationMs = chunk.durationMs > 0 ? chunk.durationMs : audio.durationMs;
        if (response.status < 200 || response.status >= 300) {
          // Silence or music-only audio, including the 2-second test-connection tone.
          if (!dashscopeNoSpeech(response.status, text)) {
            throw httpError(response.status, text);
          }
          results.push({
            offsetMs: chunk.startMs,
            result: emptyDashscopeResult({ model: this.modelId, ...(durationMs === undefined ? {} : { durationMs }) }),
          });
        } else {
          results.push({
            offsetMs: chunk.startMs,
            result: canonicalFromDashscopeResponse(text, {
              model: this.modelId,
              ...(durationMs === undefined ? {} : { durationMs }),
            }),
          });
        }
        onProgress?.(Math.min(1, (index + 1) / chunks.length));
      }
    } finally {
      for (const chunk of chunks) {
        if (chunk.scratchRef !== undefined) {
          await this.options.files.remove(chunk.scratchRef);
        }
      }
    }
    onProgress?.(1);
    return mergeChunkResults(results, { model: this.modelId, ...(audio.durationMs === undefined ? {} : { durationMs: audio.durationMs }) });
  }

  private async dashscopeChunks(
    audio: AsrTranscribeInput["audio"],
    signal: AbortSignal,
  ): Promise<Array<{ startMs: number; durationMs: number; bytes: Uint8Array; mimeType: string; sampleRate?: number; scratchRef?: string }>> {
    const plan = planDashscopeChunks(audio.durationMs, audio.sizeBytes);
    if (plan.length === 1 && audio.sizeBytes <= DASHSCOPE_CHUNK_MAX_BYTES && base64ByteLength(audio.sizeBytes) <= DASHSCOPE_BASE64_MAX_BYTES) {
      return [{ startMs: 0, durationMs: audio.durationMs ?? 0, bytes: await readAll(this.options.files.read(audio.storageRef)), mimeType: audio.mimeType }];
    }
    if (this.options.runner === undefined || this.options.binDir === undefined) {
      throw amberError("asr_failed", "DashScope sync ASR needs ffmpeg to split long audio", { code: "asr_failed.invalid_audio" });
    }
    const id = this.options.newId?.() ?? monotonicFactory()();
    const source = this.options.files.pathOf(audio.storageRef);
    const chunks: Array<{ startMs: number; durationMs: number; bytes: Uint8Array; mimeType: string; sampleRate?: number; scratchRef?: string }> = [];
    for (const [index, item] of plan.entries()) {
      const scratchRef = `tmp/asr-custom/${id}-${index}.mp3`;
      const output = this.options.files.pathOf(scratchRef);
      await this.options.files.writeAtomic(scratchRef, new Uint8Array());
      const startSec = (item.startMs / 1000).toFixed(3);
      const durationSec = item.durationMs > 0 ? (item.durationMs / 1000).toFixed(3) : undefined;
      const result = await this.options.runner.run(
        {
          command: join(this.options.binDir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"),
          args: [
            "-hide_banner",
            "-nostdin",
            "-y",
            "-ss",
            startSec,
            ...(durationSec === undefined ? [] : ["-t", durationSec]),
            "-i",
            source,
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "64k",
            "-f",
            "mp3",
            output,
          ],
          env: childProcessEnv(this.options.env ?? {}),
          timeoutMs: FFMPEG_TIMEOUT_MS,
        },
        { signal },
      );
      if (result.exitCode !== 0) {
        throw amberError("internal", `ffmpeg exited with ${result.exitCode ?? result.signal}`, { code: "internal.tool_failed" });
      }
      const bytes = await readAll(this.options.files.read(scratchRef));
      if (bytes.byteLength > DASHSCOPE_CHUNK_MAX_BYTES || base64ByteLength(bytes.byteLength) > DASHSCOPE_BASE64_MAX_BYTES) {
        throw amberError("asr_failed", "a DashScope audio chunk exceeds the Base64 size limit", { code: "asr_failed.invalid_audio" });
      }
      chunks.push({ startMs: item.startMs, durationMs: item.durationMs, bytes, mimeType: "audio/mpeg", sampleRate: 16000, scratchRef });
    }
    return chunks;
  }
}

function dashscopePayload(model: string, bytes: Uint8Array, mimeType: string, language: string | undefined, sampleRate: number | undefined): string {
  const format = formatOf(mimeType);
  const mime = mimeOf(format, mimeType);
  return JSON.stringify({
    model,
    input: {
      messages: [
        {
          role: "user",
          content: [{ type: "input_audio", input_audio: { data: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` } }],
        },
      ],
    },
    parameters: {
      format,
      // Transcoded chunks are 16 kHz; original single-chunk files keep their own rate.
      ...(sampleRate === undefined ? {} : { sample_rate: sampleRate }),
      ...(language === undefined ? {} : { language_hints: [language] }),
    },
  });
}

function formatOf(mimeType: string): string {
  const subtype = mimeType.split("/")[1]?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (subtype === "mpeg" || subtype === "mp3") return "mp3";
  if (subtype === "x-wav" || subtype === "wav" || subtype === "wave") return "wav";
  if (subtype === "flac" || subtype === "x-flac") return "flac";
  if (subtype === "ogg" || subtype === "opus") return subtype;
  return subtype === "" ? "wav" : subtype;
}

function mimeOf(format: string, mimeType: string): string {
  if (format === "mp3") return "audio/mpeg";
  if (mimeType.startsWith("audio/")) return mimeType.split(";")[0] ?? `audio/${format}`;
  return `audio/${format}`;
}

function baseUrlOf(profile: AsrProviderProfile): string {
  if (profile.baseURL === undefined || profile.baseURL.trim() === "") {
    throw amberError("asr_unconfigured", "custom ASR profile has no Base URL");
  }
  return profile.baseURL;
}

function openaiBaseUrlOf(profile: AsrProviderProfile): string {
  return normalizeAsrTranscriptionBaseUrl(baseUrlOf(profile));
}

function apiKey(profile: AsrProviderProfile, secrets: Pick<SecretStore, "reveal">): string {
  if (profile.credentialRef === undefined) {
    throw amberError("asr_unconfigured", "ASR profile has no credential");
  }
  return secrets.reveal(profile.userId, profile.credentialRef);
}

function revealVersioned(profile: AsrProviderProfile, secrets: Pick<SecretStore, "revealVersioned">): ReturnType<SecretStore["revealVersioned"]> {
  if (profile.credentialRef === undefined) {
    throw amberError("asr_unconfigured", "ASR profile has no credential");
  }
  return secrets.revealVersioned(profile.userId, profile.credentialRef);
}

function languageOf(language: string | undefined): string | undefined {
  if (language === undefined || language.trim() === "") {
    return undefined;
  }
  try {
    return Intl.getCanonicalLocales(language)[0]?.split("-")[0];
  } catch {
    const primary = language.trim().split("-")[0];
    return primary === undefined || primary === "" ? undefined : primary.toLowerCase();
  }
}

function promptOf(terms: readonly string[]): string | undefined {
  const prompt = terms.map((term) => term.trim()).filter((term) => term !== "").join(", ");
  if (prompt === "") {
    return undefined;
  }
  return prompt.slice(0, PROMPT_MAX_CHARS);
}

function extensionOf(mimeType: string): string {
  const subtype = mimeType.split("/")[1]?.split(";")[0]?.trim();
  return subtype === undefined || !/^[a-z0-9.+-]+$/i.test(subtype) ? "" : `.${subtype.replace(/^x-/, "")}`;
}

async function readAll(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function* withProgress(
  chunks: AsyncIterable<Uint8Array>,
  total: number,
  onProgress: ((progress: number) => void) | undefined,
): AsyncIterable<Uint8Array> {
  let sent = 0;
  for await (const chunk of chunks) {
    sent += chunk.byteLength;
    yield chunk;
    if (onProgress !== undefined && total > 0) {
      onProgress(Math.min(1, sent / total) * UPLOAD_PROGRESS_SHARE);
    }
  }
}
