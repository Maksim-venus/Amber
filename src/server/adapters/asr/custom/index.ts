import { ASR_PRESETS, asrModelFamily, normalizeAsrTranscriptionBaseUrl } from "../../../../shared/asr-presets.ts";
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
import type { SecretStore } from "../../../ports/secret-store.ts";
import { multipartStream } from "../shared/multipart.ts";
import { httpError, transportError, unsupportedOptionalParam } from "./errors.ts";
import { canonicalFromResponse } from "./result.ts";

export { canonicalFromResponse } from "./result.ts";
export { normalizeAsrTranscriptionBaseUrl } from "../../../../shared/asr-presets.ts";

export const CUSTOM_DESCRIPTOR: AsrProviderDescriptor = ASR_PRESETS.custom;

const MS_PER_MINUTE = 60_000;
const TIMEOUT_PER_AUDIO_MS = 1;
const PROBE_TIMEOUT_MS = 20_000;
const UPLOAD_PROGRESS_SHARE = 0.5;
/** Conservative prompt length: OpenAI documents about 224 tokens. */
const PROMPT_MAX_CHARS = 800;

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
  chunkingStrategy: "providerManaged",
  delivery: "sync",
};

export interface CustomAsrProviderFactoryOptions {
  http: OutboundHttpClient;
  files: Pick<FileStore, "read">;
  secrets: Pick<SecretStore, "reveal" | "revealVersioned">;
  now?: () => number;
}

/**
 * OpenAI-compatible Audio Transcriptions (`POST .../audio/transcriptions`).
 * Everything named after the protocol stays in this directory. Callers see `CanonicalAsrResult` only.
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
    let response: OutboundResponse;
    let body: string;
    try {
      response = await this.options.http.request({
        url: `${baseUrlOf(profile)}/models`,
        method: "GET",
        headers: { authorization: `Bearer ${apiKey(profile, this.options.secrets)}`, accept: "application/json" },
        signal,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      body = await response.text();
    } catch (error) {
      throw transportError(error, signal, false);
    }
    // Some local servers have no /models listing; a missing route is not a bad key.
    if (response.status === 404 || response.status === 405) {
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
          url: `${baseUrlOf(this.profile)}/audio/transcriptions`,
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
}

function baseUrlOf(profile: AsrProviderProfile): string {
  if (profile.baseURL === undefined || profile.baseURL.trim() === "") {
    throw amberError("asr_unconfigured", "custom ASR profile has no Base URL");
  }
  return normalizeAsrTranscriptionBaseUrl(profile.baseURL);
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
