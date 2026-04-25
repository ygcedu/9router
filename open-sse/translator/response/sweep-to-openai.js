import { register } from "../index.js";
import { FORMATS } from "../formats.js";

/**
 * Sweep response translation - passthrough since executor handles conversion
 * SweepExecutor already converts JSON Patch stream to OpenAI SSE format
 */
export function sweepToOpenAIResponse(chunk, state) {
  if (!chunk) return null;

  // If already in OpenAI format, return as-is
  if (chunk.object === "chat.completion.chunk" && chunk.choices) {
    return chunk;
  }

  // If it's a completion object (non-streaming), return as-is
  if (chunk.object === "chat.completion" && chunk.choices) {
    return chunk;
  }

  // Pass through other chunks
  return chunk;
}

register(FORMATS.SWEEP, FORMATS.OPENAI, null, sweepToOpenAIResponse);