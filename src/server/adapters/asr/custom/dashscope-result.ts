import type { CanonicalAsrResult } from "../../../domain/asr.ts";
import { amberError } from "../../../domain/errors.ts";
import type { TranscriptWord } from "../../../domain/transcript.ts";
import type { CanonicalContext } from "./result.ts";

interface TimedText {
  text: string;
  startMs: number;
  endMs: number;
}

/** Empty transcript for a DashScope chunk that contained no speech. */
export function emptyDashscopeResult(context: CanonicalContext): CanonicalAsrResult {
  return {
    text: "",
    language: "und",
    segments: [],
    provider: "custom",
    model: context.model,
    durationMs: context.durationMs ?? 0,
  };
}

/**
 * Turns a DashScope multimodal-generation ASR answer into `CanonicalAsrResult`.
 * Accepts a single JSON object or an SSE stream of `data:` events. Sentence and word
 * times are milliseconds. Missing timestamps fall back to one segment over the chunk.
 */
export function canonicalFromDashscopeResponse(body: string, context: CanonicalContext): CanonicalAsrResult {
  const payloads = dashscopePayloads(body);
  if (payloads.length === 0) {
    throw amberError("asr_timeout", "DashScope transcription answered with an unreadable body");
  }
  const sentences: TimedText[] = [];
  const words: TranscriptWord[] = [];
  let text = "";
  let durationMs = context.durationMs ?? 0;
  for (const payload of payloads) {
    const output = asRecord(payload["output"]);
    if (output === undefined) {
      continue;
    }
    if (typeof output["text"] === "string" && output["text"] !== "") {
      text = output["text"];
    }
    const choiceText = choiceContent(output);
    if (text === "" && choiceText !== undefined) {
      text = choiceText;
    }
    for (const sentence of sentencesOf(output)) {
      const parsed = parseSentence(sentence);
      if (parsed === undefined) {
        continue;
      }
      if (parsed.sentenceEnd === false) {
        continue;
      }
      sentences.push({ text: parsed.text, startMs: parsed.startMs, endMs: parsed.endMs });
      words.push(...parsed.words);
    }
    const usage = asRecord(payload["usage"]);
    if (typeof usage?.["duration"] === "number" && Number.isFinite(usage["duration"])) {
      durationMs = Math.max(durationMs, Math.round(usage["duration"] * 1000));
    }
  }
  if (text === "" && sentences.length > 0) {
    text = sentences.map((sentence) => sentence.text).join("");
  }
  const endMs = durationMs || sentences.at(-1)?.endMs || words.at(-1)?.endMs || context.durationMs || 0;
  return {
    text,
    language: "und",
    segments: sentences.length > 0 ? sentences : text === "" ? [] : [{ startMs: 0, endMs, text }],
    ...(words.length === 0 ? {} : { words }),
    provider: "custom",
    model: context.model,
    durationMs: endMs,
  };
}

/** Shifts every timestamp of a chunk result by the chunk's start offset and concatenates. */
export function mergeChunkResults(chunks: ReadonlyArray<{ offsetMs: number; result: CanonicalAsrResult }>, context: CanonicalContext): CanonicalAsrResult {
  const segments: CanonicalAsrResult["segments"] = [];
  const words: TranscriptWord[] = [];
  const texts: string[] = [];
  let durationMs = context.durationMs ?? 0;
  for (const chunk of chunks) {
    if (chunk.result.text !== "") {
      texts.push(chunk.result.text);
    }
    for (const segment of chunk.result.segments) {
      segments.push({ ...segment, startMs: segment.startMs + chunk.offsetMs, endMs: segment.endMs + chunk.offsetMs });
    }
    for (const word of chunk.result.words ?? []) {
      words.push({ ...word, startMs: word.startMs + chunk.offsetMs, endMs: word.endMs + chunk.offsetMs });
    }
    durationMs = Math.max(durationMs, chunk.offsetMs + chunk.result.durationMs);
  }
  return {
    text: texts.join(""),
    language: chunks[0]?.result.language ?? "und",
    segments,
    ...(words.length === 0 ? {} : { words }),
    provider: "custom",
    model: context.model,
    durationMs,
  };
}

function dashscopePayloads(body: string): Array<Record<string, unknown>> {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    const parsed = parseObject(trimmed);
    return parsed === undefined ? [] : [parsed];
  }
  const payloads: Array<Record<string, unknown>> = [];
  for (const line of trimmed.split(/\r?\n/u)) {
    const data = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (data === "" || data === "[DONE]") {
      continue;
    }
    const parsed = parseObject(data);
    if (parsed !== undefined) {
      payloads.push(parsed);
    }
  }
  return payloads;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function choiceContent(output: Record<string, unknown>): string | undefined {
  const choices = output["choices"];
  if (!Array.isArray(choices) || choices.length === 0) {
    return undefined;
  }
  const message = asRecord(asRecord(choices[0])?.["message"]);
  const content = message?.["content"];
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof asRecord(part)?.["text"] === "string" ? String(asRecord(part)?.["text"]) : ""))
      .join("");
  }
  return undefined;
}

function sentencesOf(output: Record<string, unknown>): unknown[] {
  if (Array.isArray(output["sentences"])) {
    return output["sentences"];
  }
  return output["sentence"] === undefined ? [] : [output["sentence"]];
}

function parseSentence(value: unknown): { text: string; startMs: number; endMs: number; sentenceEnd?: boolean; words: TranscriptWord[] } | undefined {
  const sentence = asRecord(value);
  if (sentence === undefined || typeof sentence["text"] !== "string" || sentence["text"].trim() === "") {
    return undefined;
  }
  const startMs = timeMs(sentence["begin_time"] ?? sentence["start_time"] ?? sentence["start"]);
  const endMs = timeMs(sentence["end_time"] ?? sentence["end"]);
  const words = Array.isArray(sentence["words"]) ? sentence["words"].flatMap((word) => parseWord(word) ?? []) : [];
  const resolvedStart = startMs ?? words[0]?.startMs ?? 0;
  const resolvedEnd = Math.max(resolvedStart, endMs ?? words.at(-1)?.endMs ?? resolvedStart);
  return {
    text: sentence["text"],
    startMs: resolvedStart,
    endMs: resolvedEnd,
    ...(typeof sentence["sentence_end"] === "boolean" ? { sentenceEnd: sentence["sentence_end"] } : {}),
    words,
  };
}

function parseWord(value: unknown): TranscriptWord | undefined {
  const word = asRecord(value);
  if (word === undefined) {
    return undefined;
  }
  const text = `${typeof word["text"] === "string" ? word["text"] : typeof word["word"] === "string" ? word["word"] : ""}${typeof word["punctuation"] === "string" ? word["punctuation"] : ""}`;
  if (text.trim() === "") {
    return undefined;
  }
  const startMs = timeMs(word["begin_time"] ?? word["start_time"] ?? word["start"]);
  const endMs = timeMs(word["end_time"] ?? word["end"]);
  if (startMs === undefined || endMs === undefined) {
    return undefined;
  }
  return { text, startMs, endMs: Math.max(startMs, endMs) };
}

/** DashScope times are milliseconds; a fractional value under 1000 is treated as seconds. */
function timeMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const ms = value > 0 && value < 1000 && !Number.isInteger(value) ? value * 1000 : value;
  return Math.max(0, Math.round(ms));
}
