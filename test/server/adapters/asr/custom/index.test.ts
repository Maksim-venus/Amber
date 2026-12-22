import { describe, expect, it } from "vitest";
import { CUSTOM_DESCRIPTOR, CustomAsrProviderFactory } from "../../../../../src/server/adapters/asr/custom/index.ts";
import { isAmberError } from "../../../../../src/server/domain/errors.ts";
import type { AsrProviderProfile } from "../../../../../src/server/domain/provider-profile.ts";
import type { AsrTranscribeOptions } from "../../../../../src/server/ports/asr-provider.ts";
import { OutboundHttpError, type OutboundRequest, type OutboundResponse, type OutboundStreamBody } from "../../../../../src/server/ports/outbound-http.ts";
import { ASR_PRESETS } from "../../../../../src/shared/asr-presets.ts";

const API_KEY = "<custom-asr-test-key>";
const AUDIO = new Uint8Array(Array.from({ length: 2048 }, (_, index) => index % 251));
const PROFILE: AsrProviderProfile = {
  id: "asr-c",
  userId: "user-1",
  name: "Custom",
  provider: "custom",
  models: [{ modelId: "whisper-1", family: "openai_transcriptions" }],
  credentialRef: "secret-1",
  baseURL: "https://asr.example.test/v1/audio/transcriptions/",
  createdAt: 0,
};

interface Captured {
  request: OutboundRequest;
  bytes?: Buffer;
}

type Answer = { status?: number; body?: string } | Error;

class CapturingHttp {
  readonly captured: Captured[] = [];
  private readonly answers: Answer[];

  constructor(answers: Answer[]) {
    this.answers = answers;
  }

  async request(request: OutboundRequest): Promise<OutboundResponse> {
    const entry: Captured = { request };
    this.captured.push(entry);
    if (typeof request.body === "object" && request.body !== null && "stream" in request.body) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of (request.body as OutboundStreamBody).stream) {
        chunks.push(chunk);
      }
      entry.bytes = Buffer.concat(chunks);
    }
    const answer = this.answers.shift() ?? { status: 500, body: "no scripted answer" };
    if (answer instanceof Error) {
      throw answer;
    }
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

function chunked(bytes: Uint8Array): (ref: string) => AsyncIterable<Uint8Array> {
  return async function* () {
    yield bytes;
  };
}

function setup(answers: Answer[]) {
  const http = new CapturingHttp(answers);
  const factory = new CustomAsrProviderFactory({
    http,
    files: {
      read: chunked(AUDIO),
      pathOf: (ref) => `/data/${ref}`,
      writeAtomic: async () => ({ sizeBytes: 0, digest: "sha256:0" }),
      remove: async () => undefined,
    },
    secrets: {
      reveal: () => API_KEY,
      revealVersioned: () => ({ plaintext: API_KEY, version: { versionId: "v1", setAt: 1 } }),
    },
  });
  return { http, factory, provider: factory.create(PROFILE, "whisper-1") };
}

const options = (): AsrTranscribeOptions => ({ signal: new AbortController().signal, onRequestStart: () => undefined });

function multipartText(bytes: Buffer | undefined): string {
  return bytes?.toString("utf8") ?? "";
}

describe("CustomAsrProviderFactory", () => {
  it("publishes the shared custom preset", () => {
    expect(CUSTOM_DESCRIPTOR).toBe(ASR_PRESETS.custom);
  });

  it("posts OpenAI-compatible multipart transcriptions and never puts the key in the URL", async () => {
    const { http, provider } = setup([
      {
        body: JSON.stringify({
          text: "hello",
          language: "en",
          duration: 1,
          segments: [{ start: 0, end: 1, text: "hello" }],
        }),
      },
    ]);
    const starts: unknown[] = [];
    const result = await provider.transcribe(
      { audio: { storageRef: "audio", mimeType: "audio/flac", sizeBytes: AUDIO.byteLength, durationMs: 1000 }, language: "zh-CN", terminology: [{ id: "t", ordinal: 0, term: "Amber", normalizedKey: "amber" }] },
      { ...options(), onRequestStart: (info) => starts.push(info) },
    );
    expect(result.segments).toEqual([{ startMs: 0, endMs: 1000, text: "hello" }]);
    expect(starts).toHaveLength(1);
    const sent = http.captured[0]?.request;
    expect(sent?.url).toBe("https://asr.example.test/v1/audio/transcriptions");
    expect(sent?.headers?.authorization).toBe(`Bearer ${API_KEY}`);
    expect(sent?.url.includes(API_KEY)).toBe(false);
    const body = multipartText(http.captured[0]?.bytes);
    expect(body).toContain('name="model"');
    expect(body).toContain("whisper-1");
    expect(body).toContain("verbose_json");
    expect(body).toContain("timestamp_granularities[]");
    expect(body).toContain('name="language"');
    expect(body).toContain("zh");
    expect(body).toContain("Amber");
    expect(body).not.toContain(API_KEY);
  });

  it("retries without timestamp_granularities when the provider rejects that parameter", async () => {
    const { http, provider } = setup([
      { status: 400, body: JSON.stringify({ error: { message: "timestamp_granularities is not supported", param: "timestamp_granularities" } }) },
      { body: JSON.stringify({ text: "ok", segments: [{ start: 0, end: 0.5, text: "ok" }] }) },
    ]);
    const result = await provider.transcribe(
      { audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength, durationMs: 500 }, terminology: [] },
      options(),
    );
    expect(result.text).toBe("ok");
    expect(http.captured).toHaveLength(2);
    expect(multipartText(http.captured[1]?.bytes)).not.toContain("timestamp_granularities[]");
    expect(multipartText(http.captured[1]?.bytes)).toContain("verbose_json");
  });

  it("maps an invalid key to asr_failed.auth and a lost paid answer to asr_timeout", async () => {
    const denied = setup([{ status: 401, body: JSON.stringify({ error: { message: "invalid api key" } }) }]);
    await expect(
      denied.provider.transcribe({ audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength }, terminology: [] }, options()),
    ).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.code === "asr_failed.auth");

    const lost = setup([new OutboundHttpError("after_send", "network")]);
    await expect(
      lost.provider.transcribe({ audio: { storageRef: "audio", mimeType: "audio/wav", sizeBytes: AUDIO.byteLength }, terminology: [] }, options()),
    ).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.class === "asr_timeout");
  });

  it("probes GET /models and treats a missing listing as an accepted key", async () => {
    const missing = setup([{ status: 404, body: "nope" }]);
    await expect(missing.factory.probe(PROFILE, new AbortController().signal)).resolves.toEqual({});
    expect(missing.http.captured[0]?.request.url).toBe("https://asr.example.test/v1/models");

    const bad = setup([{ status: 401, body: JSON.stringify({ error: { message: "bad key" } }) }]);
    await expect(bad.factory.probe(PROFILE, new AbortController().signal)).rejects.toSatisfy(
      (error: unknown) => isAmberError(error) && error.appError.code === "asr_failed.auth",
    );
  });
});
