import { describe, expect, it } from "vitest";
import { CustomAsrProviderFactory } from "../../../../../src/server/adapters/asr/custom/index.ts";
import { canonicalFromDashscopeResponse, mergeChunkResults } from "../../../../../src/server/adapters/asr/custom/dashscope-result.ts";
import { dashscopeNoSpeech } from "../../../../../src/server/adapters/asr/custom/errors.ts";
import { planDashscopeChunks } from "../../../../../src/server/adapters/asr/custom/chunk.ts";
import { isAmberError } from "../../../../../src/server/domain/errors.ts";
import type { AsrProviderProfile } from "../../../../../src/server/domain/provider-profile.ts";
import type { OutboundRequest, OutboundResponse } from "../../../../../src/server/ports/outbound-http.ts";
import { dashscopeMultimodalGenerationUrl } from "../../../../../src/shared/asr-presets.ts";

const API_KEY = "<custom-asr-test-key>";
const AUDIO = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const PROFILE: AsrProviderProfile = {
  id: "asr-d",
  userId: "user-1",
  name: "TokenPlan",
  provider: "custom",
  models: [{ modelId: "qwen-audio-3.0-asr-flash", family: "openai_transcriptions" }],
  credentialRef: "secret-1",
  baseURL: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  providerConfig: { protocol: "dashscope_multimodal" },
  createdAt: 0,
};

class CapturingHttp {
  readonly captured: OutboundRequest[] = [];
  private readonly answers: Array<{ status?: number; body?: string }>;
  constructor(answers: Array<{ status?: number; body?: string }>) {
    this.answers = answers;
  }
  async request(request: OutboundRequest): Promise<OutboundResponse> {
    this.captured.push(request);
    const answer = this.answers.shift() ?? { status: 500, body: "missing" };
    const text = answer.body ?? "";
    return {
      status: answer.status ?? 200,
      headers: new Map(),
      body: (async function* () {
        yield new TextEncoder().encode(text);
      })(),
      text: async () => text,
    };
  }
}

function setup(answers: Array<{ status?: number; body?: string }>, profile: AsrProviderProfile = PROFILE) {
  const http = new CapturingHttp(answers);
  const factory = new CustomAsrProviderFactory({
    http,
    files: {
      read: async function* () {
        yield AUDIO;
      },
      pathOf: (ref) => `/data/${ref}`,
      writeAtomic: async () => ({ sizeBytes: 0, digest: "sha256:0" }),
      remove: async () => undefined,
    },
    secrets: {
      reveal: () => API_KEY,
      revealVersioned: () => ({ plaintext: API_KEY, version: { versionId: "v1", setAt: 1 } }),
    },
  });
  return { http, factory, provider: factory.create(profile, profile.models[0]!.modelId) };
}

describe("dashscopeMultimodalGenerationUrl", () => {
  it("normalizes TokenPlan and compatible-mode pastes to the generation endpoint", () => {
    const expected = "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";
    expect(dashscopeMultimodalGenerationUrl("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1")).toBe(expected);
    expect(dashscopeMultimodalGenerationUrl("https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1")).toBe(expected);
    expect(dashscopeMultimodalGenerationUrl("https://token-plan.cn-beijing.maas.aliyuncs.com")).toBe(expected);
    expect(dashscopeMultimodalGenerationUrl(`${expected}/`)).toBe(expected);
  });

  it("keeps a custom path prefix that is not compatible-mode or api/v1", () => {
    expect(dashscopeMultimodalGenerationUrl("https://asr.example.test/proxy")).toBe(
      "https://asr.example.test/proxy/api/v1/services/aigc/multimodal-generation/generation",
    );
  });
});

describe("DashScope sync custom ASR", () => {
  it("posts JSON Base64 audio to the generation endpoint and never puts the key in the URL", async () => {
    const { http, provider } = setup([
      {
        body: JSON.stringify({
          output: {
            text: "你好",
            sentence: {
              begin_time: 120,
              end_time: 800,
              text: "你好",
              sentence_end: true,
              words: [{ text: "你好", begin_time: 120, end_time: 800, punctuation: "" }],
            },
          },
          usage: { duration: 1 },
        }),
      },
    ]);
    const result = await provider.transcribe(
      { audio: { storageRef: "audio", mimeType: "audio/flac", sizeBytes: AUDIO.byteLength, durationMs: 1000 }, language: "zh-CN", terminology: [] },
      { signal: new AbortController().signal, onRequestStart: () => undefined },
    );
    expect(result.segments).toEqual([{ startMs: 120, endMs: 800, text: "你好" }]);
    expect(result.words).toEqual([{ text: "你好", startMs: 120, endMs: 800 }]);
    const sent = http.captured[0];
    expect(sent?.url).toBe("https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
    expect(sent?.headers?.authorization).toBe(`Bearer ${API_KEY}`);
    expect(sent?.headers?.["content-type"]).toBe("application/json");
    expect(sent?.url.includes(API_KEY)).toBe(false);
    const payload = JSON.parse(String(sent?.body)) as {
      model: string;
      parameters: { format: string; sample_rate?: number; language_hints?: string[] };
      input: { messages: Array<{ content: Array<{ input_audio: { data: string } }> }> };
    };
    expect(payload.model).toBe("qwen-audio-3.0-asr-flash");
    expect(payload.parameters.format).toBe("flac");
    expect(payload.parameters.sample_rate).toBeUndefined();
    expect(payload.parameters.language_hints).toEqual(["zh"]);
    expect(payload.input.messages[0]?.content[0]?.input_audio.data.startsWith("data:audio/flac;base64,")).toBe(true);
    expect(String(sent?.body).includes(API_KEY)).toBe(false);
  });

  it("falls back to output.text when sentence timestamps are missing", () => {
    const result = canonicalFromDashscopeResponse(JSON.stringify({ output: { text: "only text" }, usage: { duration: 2 } }), { model: "m", durationMs: 2000 });
    expect(result.segments).toEqual([{ startMs: 0, endMs: 2000, text: "only text" }]);
  });

  it("reads choices content and output.sentences", () => {
    const choices = canonicalFromDashscopeResponse(JSON.stringify({ output: { choices: [{ message: { content: "from choices" } }] } }), { model: "m", durationMs: 500 });
    expect(choices.text).toBe("from choices");
    const sentences = canonicalFromDashscopeResponse(
      JSON.stringify({
        output: {
          sentences: [
            { text: "一", begin_time: 0, end_time: 400 },
            { text: "二", start_time: 400, end_time: 900 },
          ],
        },
      }),
      { model: "m" },
    );
    expect(sentences.segments.map((segment) => segment.text)).toEqual(["一", "二"]);
  });

  it("maps an invalid key to asr_failed.auth", async () => {
    const { provider } = setup([{ status: 401, body: JSON.stringify({ code: "InvalidApiKey", message: "Invalid API-key" }) }]);
    await expect(
      provider.transcribe({ audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength, durationMs: 500 }, terminology: [] }, { signal: new AbortController().signal, onRequestStart: () => undefined }),
    ).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.code === "asr_failed.auth");
  });

  it("treats HTTP 400 {} as no speech so the 2-second test-connection tone can succeed", async () => {
    expect(dashscopeNoSpeech(400, "{}")).toBe(true);
    expect(dashscopeNoSpeech(400, " {} ")).toBe(true);
    expect(dashscopeNoSpeech(400, JSON.stringify({ code: "InvalidParameter", message: "bad audio" }))).toBe(false);
    expect(dashscopeNoSpeech(401, "{}")).toBe(false);

    const { provider } = setup([{ status: 400, body: "{}" }]);
    const result = await provider.transcribe(
      { audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength, durationMs: 2000 }, language: "zh", terminology: [] },
      { signal: new AbortController().signal, onRequestStart: () => undefined },
    );
    expect(result).toMatchObject({ text: "", segments: [], provider: "custom", model: "qwen-audio-3.0-asr-flash", durationMs: 2000 });
  });

  it("still fails HTTP 400 with a real error body, 401, and 404", async () => {
    const invalid = setup([{ status: 400, body: JSON.stringify({ code: "InvalidParameter", message: "The audio format is illegal" }) }]);
    await expect(
      invalid.provider.transcribe({ audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength, durationMs: 500 }, terminology: [] }, { signal: new AbortController().signal, onRequestStart: () => undefined }),
    ).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.code === "asr_failed.invalid_audio");

    const denied = setup([{ status: 401, body: JSON.stringify({ code: "InvalidApiKey", message: "Invalid API-key provided." }) }]);
    await expect(
      denied.provider.transcribe({ audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength, durationMs: 500 }, terminology: [] }, { signal: new AbortController().signal, onRequestStart: () => undefined }),
    ).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.code === "asr_failed.auth");

    const missing = setup([{ status: 404, body: JSON.stringify({ code: "InvalidParameter", message: "Model not exist." }) }]);
    await expect(
      missing.provider.transcribe({ audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength, durationMs: 500 }, terminology: [] }, { signal: new AbortController().signal, onRequestStart: () => undefined }),
    ).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.code === "asr_failed.model_unavailable");
  });
});

describe("DashScope chunk planning and merge", () => {
  it("splits audio longer than 4.5 minutes", () => {
    expect(planDashscopeChunks(600_000, 1000)).toEqual([
      { startMs: 0, durationMs: 270_000 },
      { startMs: 270_000, durationMs: 270_000 },
      { startMs: 540_000, durationMs: 60_000 },
    ]);
  });

  it("transcribes long audio in chunks and offsets the returned timestamps", async () => {
    const http = new CapturingHttp([
      { body: JSON.stringify({ output: { text: "前", sentence: { text: "前", begin_time: 0, end_time: 100, sentence_end: true } }, usage: { duration: 270 } }) },
      { body: JSON.stringify({ output: { text: "后", sentence: { text: "后", begin_time: 10, end_time: 80, sentence_end: true } }, usage: { duration: 30 } }) },
    ]);
    const reads = new Map<string, Uint8Array>([
      ["audio", AUDIO],
      ["tmp/asr-custom/chunk-0.mp3", AUDIO],
      ["tmp/asr-custom/chunk-1.mp3", AUDIO],
    ]);
    const ffmpegArgs: string[][] = [];
    const factory = new CustomAsrProviderFactory({
      http,
      files: {
        read: async function* (ref) {
          yield reads.get(ref) ?? AUDIO;
        },
        pathOf: (ref) => `/data/${ref}`,
        writeAtomic: async (ref) => {
          reads.set(ref, AUDIO);
          return { sizeBytes: AUDIO.byteLength, digest: "sha256:0" };
        },
        remove: async () => undefined,
      },
      secrets: {
        reveal: () => API_KEY,
        revealVersioned: () => ({ plaintext: API_KEY, version: { versionId: "v1", setAt: 1 } }),
      },
      runner: {
        run: async (spec) => {
          ffmpegArgs.push([...spec.args]);
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
      },
      binDir: "/opt/amber/bin",
      newId: () => "chunk",
    });
    const provider = factory.create(PROFILE, "qwen-audio-3.0-asr-flash");
    const result = await provider.transcribe(
      { audio: { storageRef: "audio", mimeType: "audio/flac", sizeBytes: AUDIO.byteLength, durationMs: 300_000 }, terminology: [] },
      { signal: new AbortController().signal, onRequestStart: () => undefined },
    );
    expect(http.captured).toHaveLength(2);
    expect(ffmpegArgs[0]).toEqual(expect.arrayContaining(["-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3"]));
    const chunkPayload = JSON.parse(String(http.captured[0]?.body)) as { parameters: { format: string; sample_rate?: number }; input: { messages: Array<{ content: Array<{ input_audio: { data: string } }> }> } };
    expect(chunkPayload.parameters.format).toBe("mp3");
    expect(chunkPayload.parameters.sample_rate).toBe(16000);
    expect(chunkPayload.input.messages[0]?.content[0]?.input_audio.data.startsWith("data:audio/mpeg;base64,")).toBe(true);
    expect(result.segments).toEqual([
      { startMs: 0, endMs: 100, text: "前" },
      { startMs: 270_010, endMs: 270_080, text: "后" },
    ]);
    expect(result.text).toBe("前后");
  });

  it("skips silent chunks that answer HTTP 400 {} and still offsets later speech", async () => {
    const http = new CapturingHttp([
      { body: JSON.stringify({ output: { text: "前", sentence: { text: "前", begin_time: 0, end_time: 100, sentence_end: true } }, usage: { duration: 270 } }) },
      { status: 400, body: "{}" },
      { body: JSON.stringify({ output: { text: "后", sentence: { text: "后", begin_time: 10, end_time: 80, sentence_end: true } }, usage: { duration: 30 } }) },
    ]);
    const reads = new Map<string, Uint8Array>([
      ["audio", AUDIO],
      ["tmp/asr-custom/chunk-0.mp3", AUDIO],
      ["tmp/asr-custom/chunk-1.mp3", AUDIO],
      ["tmp/asr-custom/chunk-2.mp3", AUDIO],
    ]);
    const factory = new CustomAsrProviderFactory({
      http,
      files: {
        read: async function* (ref) {
          yield reads.get(ref) ?? AUDIO;
        },
        pathOf: (ref) => `/data/${ref}`,
        writeAtomic: async (ref) => {
          reads.set(ref, AUDIO);
          return { sizeBytes: AUDIO.byteLength, digest: "sha256:0" };
        },
        remove: async () => undefined,
      },
      secrets: {
        reveal: () => API_KEY,
        revealVersioned: () => ({ plaintext: API_KEY, version: { versionId: "v1", setAt: 1 } }),
      },
      runner: {
        run: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "" }),
      },
      binDir: "/opt/amber/bin",
      newId: () => "chunk",
    });
    const provider = factory.create(PROFILE, "qwen-audio-3.0-asr-flash");
    const result = await provider.transcribe(
      { audio: { storageRef: "audio", mimeType: "audio/flac", sizeBytes: AUDIO.byteLength, durationMs: 600_000 }, terminology: [] },
      { signal: new AbortController().signal, onRequestStart: () => undefined },
    );
    expect(http.captured).toHaveLength(3);
    expect(result.segments).toEqual([
      { startMs: 0, endMs: 100, text: "前" },
      { startMs: 540_010, endMs: 540_080, text: "后" },
    ]);
    expect(result.text).toBe("前后");
  });

  it("offsets chunk timestamps when merging", () => {
    const merged = mergeChunkResults(
      [
        { offsetMs: 0, result: { text: "前", language: "zh", segments: [{ startMs: 0, endMs: 100, text: "前" }], words: [{ text: "前", startMs: 0, endMs: 100 }], provider: "custom", model: "m", durationMs: 100 } },
        { offsetMs: 270_000, result: { text: "后", language: "zh", segments: [{ startMs: 10, endMs: 80, text: "后" }], words: [{ text: "后", startMs: 10, endMs: 80 }], provider: "custom", model: "m", durationMs: 80 } },
      ],
      { model: "m", durationMs: 270_080 },
    );
    expect(merged.segments).toEqual([
      { startMs: 0, endMs: 100, text: "前" },
      { startMs: 270_010, endMs: 270_080, text: "后" },
    ]);
    expect(merged.words).toEqual([
      { text: "前", startMs: 0, endMs: 100 },
      { text: "后", startMs: 270_010, endMs: 270_080 },
    ]);
    expect(merged.text).toBe("前后");
  });
});
