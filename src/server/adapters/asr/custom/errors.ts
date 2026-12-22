import { amberError, type AmberError } from "../../../domain/errors.ts";
import { OutboundHttpError } from "../../../ports/outbound-http.ts";

/** Upstream text kept in an error: the service's error code and message, never request data. */
const UPSTREAM_MESSAGE_MAX_CHARS = 300;
const TRANSIENT_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 409]);

interface OpenAiError {
  code?: string;
  message?: string;
  param?: string;
}

/** `{ error: { message, type, code, param } }` of an OpenAI-compatible refusal, or DashScope `{ code, message }`. */
export function openAiError(body: string): OpenAiError {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown; code?: unknown };
    const error = parsed.error;
    if (typeof error === "object" && error !== null) {
      const record = error as Record<string, unknown>;
      const result: OpenAiError = {};
      if (typeof record["code"] === "string") result.code = record["code"];
      if (typeof record["message"] === "string") result.message = record["message"];
      if (typeof record["param"] === "string") result.param = record["param"];
      return result;
    }
    const result: OpenAiError = {};
    if (typeof parsed.code === "string") result.code = parsed.code;
    if (typeof parsed.message === "string") result.message = parsed.message;
    return result;
  } catch {
    // Not JSON: nothing is kept from it.
  }
  return {};
}

function mentions(detail: OpenAiError, pattern: RegExp): boolean {
  return [detail.code, detail.message, detail.param].some((part) => part !== undefined && pattern.test(part));
}

/**
 * DashScope sync ASR answers HTTP 400 with `{}` when the audio has no speech.
 * Any other 400 body, including one that names a `code`, `message`, or `error`, is a real refusal.
 */
export function dashscopeNoSpeech(status: number, body: string): boolean {
  if (status !== 400) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && Object.keys(parsed).length === 0;
  } catch {
    return false;
  }
}

/** Whether a 400 is about an optional transcription parameter rather than the audio or model. */
export function unsupportedOptionalParam(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) {
    return false;
  }
  const detail = openAiError(body);
  return mentions(detail, /timestamp_granularit|response_format|verbose_json/iu);
}

export function httpError(status: number, body: string): AmberError {
  const detail = openAiError(body);
  const code = detail.code;
  const upstream = [code, detail.message].filter((part) => part !== undefined).join(": ").slice(0, UPSTREAM_MESSAGE_MAX_CHARS);
  const options = upstream === "" ? {} : { upstreamMessage: upstream };
  const internal = `transcription answered HTTP ${status}${code === undefined ? "" : ` (${code})`}`;
  if (status === 402 || code === "insufficient_quota" || code === "billing_hard_limit_reached") {
    return amberError("asr_quota", internal, options);
  }
  if (mentions(detail, /model/iu) && (status === 400 || status === 404 || code === "model_not_found")) {
    return amberError("asr_failed", internal, { ...options, code: "asr_failed.model_unavailable" });
  }
  if (status === 401 || status === 403) {
    return amberError("asr_failed", internal, { ...options, code: "asr_failed.auth" });
  }
  if (status === 404) {
    return amberError("asr_failed", internal, { ...options, code: "asr_failed.auth" });
  }
  if (status === 429 || status >= 500 || TRANSIENT_CLIENT_STATUSES.has(status)) {
    return amberError("asr_failed", internal, options);
  }
  return amberError("asr_failed", internal, { ...options, code: "asr_failed.invalid_audio" });
}

export function transportError(error: unknown, signal: AbortSignal, paid: boolean): unknown {
  if (signal.aborted) {
    return signal.reason;
  }
  if (error instanceof OutboundHttpError) {
    if (error.phase === "after_send" && paid) {
      return amberError("asr_timeout", error.message);
    }
    return amberError("asr_failed", error.message, { code: "asr_failed.unreachable" });
  }
  return error;
}
