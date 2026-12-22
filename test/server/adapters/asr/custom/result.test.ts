import { describe, expect, it } from "vitest";
import { canonicalFromResponse } from "../../../../../src/server/adapters/asr/custom/result.ts";
import { isAmberError } from "../../../../../src/server/domain/errors.ts";
import { normalizeAsrTranscriptionBaseUrl } from "../../../../../src/shared/asr-presets.ts";

describe("custom ASR result parsing", () => {
  it("parses verbose_json segments and words into millisecond timestamps", () => {
    const result = canonicalFromResponse(
      JSON.stringify({
        text: "你好世界",
        language: "zh",
        duration: 2.5,
        segments: [
          { start: 0, end: 1.2, text: "你好" },
          { start: 1.2, end: 2.5, text: "世界" },
        ],
        words: [
          { word: "你好", start: 0, end: 1.2 },
          { word: "世界", start: 1.2, end: 2.5 },
        ],
      }),
      { model: "whisper-1" },
    );
    expect(result).toMatchObject({
      text: "你好世界",
      language: "zh",
      provider: "custom",
      model: "whisper-1",
      durationMs: 2500,
      segments: [
        { startMs: 0, endMs: 1200, text: "你好" },
        { startMs: 1200, endMs: 2500, text: "世界" },
      ],
      words: [
        { text: "你好", startMs: 0, endMs: 1200 },
        { text: "世界", startMs: 1200, endMs: 2500 },
      ],
    });
  });

  it("falls back to one segment when the provider returns json without timestamps", () => {
    const result = canonicalFromResponse(JSON.stringify({ text: "hello" }), { model: "whisper-1", durationMs: 4000 });
    expect(result.segments).toEqual([{ startMs: 0, endMs: 4000, text: "hello" }]);
    expect(result.durationMs).toBe(4000);
  });

  it("parses plain text and SRT answers", () => {
    expect(canonicalFromResponse("plain transcript", { model: "m", durationMs: 1000 }).text).toBe("plain transcript");
    const srt = canonicalFromResponse("1\n00:00:00,000 --> 00:00:01,500\nHello\n\n2\n00:00:01,500 --> 00:00:03,000\nWorld\n", { model: "m" });
    expect(srt.segments).toEqual([
      { startMs: 0, endMs: 1500, text: "Hello" },
      { startMs: 1500, endMs: 3000, text: "World" },
    ]);
  });

  it("refuses an unreadable paid answer", () => {
    try {
      canonicalFromResponse("{", { model: "m" });
      throw new Error("expected failure");
    } catch (error) {
      expect(isAmberError(error) && error.appError.class === "asr_timeout").toBe(true);
    }
  });
});

describe("normalizeAsrTranscriptionBaseUrl", () => {
  it("strips trailing slashes and a pasted transcriptions path", () => {
    expect(normalizeAsrTranscriptionBaseUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
    expect(normalizeAsrTranscriptionBaseUrl("https://api.openai.com/v1/audio/transcriptions")).toBe("https://api.openai.com/v1");
    expect(normalizeAsrTranscriptionBaseUrl("https://asr.local/v1/audio/transcriptions/")).toBe("https://asr.local/v1");
  });
});
