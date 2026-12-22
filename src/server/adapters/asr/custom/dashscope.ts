/** DashScope sync multimodal-generation helpers for the custom ASR adapter. */
export { canonicalFromDashscopeResponse, emptyDashscopeResult, mergeChunkResults } from "./dashscope-result.ts";
export { dashscopeNoSpeech } from "./errors.ts";
export { base64ByteLength, DASHSCOPE_BASE64_MAX_BYTES, DASHSCOPE_CHUNK_MAX_BYTES, DASHSCOPE_CHUNK_MS, planDashscopeChunks } from "./chunk.ts";
