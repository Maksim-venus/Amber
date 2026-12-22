import type { CanonicalAsrResult } from "../../../domain/asr.ts";
import { amberError } from "../../../domain/errors.ts";
import type { TranscriptWord } from "../../../domain/transcript.ts";

export interface CanonicalContext {
  model: string;
  durationMs?: number;
}

interface VerboseSegment {
  start?: number;
  end?: number;
  text?: string;
}

interface VerboseWord {
  word?: string;
  start?: number;
  end?: number;
}

/**
 * Turns an OpenAI-compatible transcription answer into `CanonicalAsrResult`.
 * `verbose_json` segments and words keep their own timing (seconds to whole milliseconds).
 * A `json` `{ text }` body or plain text becomes one segment spanning the audio.
 * SRT cues become segments. An unreadable paid answer is `asr_timeout`.
 */
export function canonicalFromResponse(text: string, context: CanonicalContext): CanonicalAsrResult {
  const trimmed = text.trim();
  if (trimmed === "") {
    throw amberError("asr_timeout", "transcription answered with an empty body");
  }
  if (trimmed.startsWith("{")) {
    return fromJson(trimmed, context);
  }
  if (looksLikeSrt(trimmed)) {
    return fromSrt(trimmed, context);
  }
  return fromPlainText(trimmed, context);
}

function fromJson(text: string, context: CanonicalContext): CanonicalAsrResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw amberError("asr_timeout", "transcription answered with something other than JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw amberError("asr_timeout", "transcription answer does not have the documented shape");
  }
  const record = parsed as Record<string, unknown>;
  const bodyText = typeof record["text"] === "string" ? record["text"] : "";
  const language = typeof record["language"] === "string" && record["language"] !== "" ? record["language"] : "und";
  const durationMs =
    typeof record["duration"] === "number" && Number.isFinite(record["duration"])
      ? Math.max(0, Math.round(record["duration"] * 1000))
      : (context.durationMs ?? 0);
  const words = Array.isArray(record["words"]) ? parseWords(record["words"]) : [];
  const segments = Array.isArray(record["segments"]) ? parseSegments(record["segments"]) : [];
  if (segments.length === 0) {
    const endMs = durationMs || words.at(-1)?.endMs || context.durationMs || 0;
    return {
      text: bodyText,
      language,
      segments: bodyText === "" ? [] : [{ startMs: 0, endMs, text: bodyText }],
      ...(words.length === 0 ? {} : { words }),
      provider: "custom",
      model: context.model,
      durationMs: endMs,
    };
  }
  return {
    text: bodyText !== "" ? bodyText : segments.map((segment) => segment.text).join(""),
    language,
    segments,
    ...(words.length === 0 ? {} : { words }),
    provider: "custom",
    model: context.model,
    durationMs: durationMs || segments.at(-1)?.endMs || 0,
  };
}

function parseSegments(values: unknown[]): Array<{ startMs: number; endMs: number; text: string }> {
  const segments: Array<{ startMs: number; endMs: number; text: string }> = [];
  for (const value of values) {
    if (typeof value !== "object" || value === null) continue;
    const segment = value as VerboseSegment;
    if (typeof segment.text !== "string" || segment.text.trim() === "") continue;
    if (typeof segment.start !== "number" || typeof segment.end !== "number") continue;
    if (!Number.isFinite(segment.start) || !Number.isFinite(segment.end)) continue;
    const startMs = Math.max(0, Math.round(segment.start * 1000));
    const endMs = Math.max(startMs, Math.round(segment.end * 1000));
    segments.push({ startMs, endMs, text: segment.text });
  }
  return segments;
}

function parseWords(values: unknown[]): TranscriptWord[] {
  const words: TranscriptWord[] = [];
  for (const value of values) {
    if (typeof value !== "object" || value === null) continue;
    const word = value as VerboseWord;
    const text = typeof word.word === "string" ? word.word : undefined;
    if (text === undefined || text.trim() === "") continue;
    if (typeof word.start !== "number" || typeof word.end !== "number") continue;
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end)) continue;
    const startMs = Math.max(0, Math.round(word.start * 1000));
    const endMs = Math.max(startMs, Math.round(word.end * 1000));
    words.push({ text, startMs, endMs });
  }
  return words;
}

function fromPlainText(text: string, context: CanonicalContext): CanonicalAsrResult {
  const durationMs = context.durationMs ?? 0;
  return {
    text,
    language: "und",
    segments: [{ startMs: 0, endMs: durationMs, text }],
    provider: "custom",
    model: context.model,
    durationMs,
  };
}

function looksLikeSrt(text: string): boolean {
  return /^\d+\s*\n\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->\s+\d{2}:\d{2}:\d{2}[,.]\d{3}/u.test(text);
}

function fromSrt(text: string, context: CanonicalContext): CanonicalAsrResult {
  const segments: Array<{ startMs: number; endMs: number; text: string }> = [];
  const blocks = text.replace(/\r\n/gu, "\n").split(/\n{2,}/u);
  for (const block of blocks) {
    const lines = block.split("\n").filter((line) => line.trim() !== "");
    const timing = lines.find((line) => line.includes("-->"));
    if (timing === undefined) continue;
    const match = /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s+-->\s+(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/u.exec(timing);
    if (match === null) continue;
    const startMs = hms(match[1], match[2], match[3], match[4]);
    const endMs = Math.max(startMs, hms(match[5], match[6], match[7], match[8]));
    const cue = lines.slice(lines.indexOf(timing) + 1).join("\n").trim();
    if (cue === "") continue;
    segments.push({ startMs, endMs, text: cue });
  }
  if (segments.length === 0) {
    throw amberError("asr_timeout", "transcription answered with unreadable subtitles");
  }
  return {
    text: segments.map((segment) => segment.text).join("\n"),
    language: "und",
    segments,
    provider: "custom",
    model: context.model,
    durationMs: context.durationMs ?? segments.at(-1)?.endMs ?? 0,
  };
}

function hms(hours: string | undefined, minutes: string | undefined, seconds: string | undefined, millis: string | undefined): number {
  return (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000 + Number(millis);
}
