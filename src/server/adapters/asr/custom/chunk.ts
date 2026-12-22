/** TokenPlan / Qwen-Audio sync ASR: one request is at most 5 minutes. */
export const DASHSCOPE_CHUNK_MS = 270_000;
/** Keep the raw chunk under 7 MB so the Base64 data URI stays under the 10 MB limit. */
export const DASHSCOPE_CHUNK_MAX_BYTES = 7 * 1024 * 1024;
export const DASHSCOPE_BASE64_MAX_BYTES = 10 * 1024 * 1024;

export interface AudioChunkPlan {
  startMs: number;
  durationMs: number;
}

/** Plans contiguous chunks of at most `DASHSCOPE_CHUNK_MS`. Unknown duration is one chunk. */
export function planDashscopeChunks(durationMs: number | undefined, sizeBytes: number): AudioChunkPlan[] {
  const duration = durationMs !== undefined && durationMs > 0 ? durationMs : undefined;
  if (duration === undefined) {
    return [{ startMs: 0, durationMs: 0 }];
  }
  if (duration <= DASHSCOPE_CHUNK_MS && sizeBytes <= DASHSCOPE_CHUNK_MAX_BYTES) {
    return [{ startMs: 0, durationMs: duration }];
  }
  const chunks: AudioChunkPlan[] = [];
  for (let startMs = 0; startMs < duration; startMs += DASHSCOPE_CHUNK_MS) {
    chunks.push({ startMs, durationMs: Math.min(DASHSCOPE_CHUNK_MS, duration - startMs) });
  }
  return chunks;
}

export function base64ByteLength(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4;
}
