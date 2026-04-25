import { randomUUID } from "crypto";
import { BaseExecutor } from "./base.js";
import fs from "fs";
import path from "path";
import os from "os";

const SWEEP_BASE_URL = "https://backend.app.sweep.dev/backend";

// Persistent device ID stored in a file to avoid generating new one each request
let persistentDeviceId = null;

function getPersistentDeviceId() {
  if (persistentDeviceId) return persistentDeviceId;

  // Try to load from file
  const configDir = path.join(os.homedir(), '.9router');
  const deviceIdFile = path.join(configDir, 'sweep-device-id');

  try {
    if (fs.existsSync(deviceIdFile)) {
      persistentDeviceId = fs.readFileSync(deviceIdFile, 'utf8').trim();
      if (persistentDeviceId) return persistentDeviceId;
    }
  } catch (e) {
    // Ignore errors, will generate new one
  }

  // Generate new device ID and save
  persistentDeviceId = randomUUID();
  try {
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true });
    }
    fs.writeFileSync(deviceIdFile, persistentDeviceId);
  } catch (e) {
    // Ignore save errors
  }

  return persistentDeviceId;
}

/**
 * SweepExecutor - handles SweepAI API
 * SweepAI uses custom JSON Patch stream protocol instead of standard SSE
 */
export class SweepExecutor extends BaseExecutor {
  constructor() {
    super("sweep", {
      baseUrl: SWEEP_BASE_URL,
      headers: {}
    });
    this._deviceId = null;
    this._debugInfo = "WebStorm 2025.2.2 (WS-252.26199.162) - OS: Windows 11 - Sweep v1.29.3";
  }

  getDeviceId() {
  if (!this._deviceId) {
    this._deviceId = getPersistentDeviceId();
  }
  return this._deviceId;
}

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    return `${SWEEP_BASE_URL}/chat`;
  }

  buildHeaders(credentials, stream = true) {
    const apiKey = credentials?.apiKey || credentials?.accessToken || '';
    return {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
      "User-Agent": "Node.js/sweep-cli 1.0.0",
      "Accept": "*/*",
      "Connection": "keep-alive"
    };
  }

  transformRequest(model, body, stream, credentials) {
    const messages = (body.messages || []).map(msg => ({
      role: msg.role,
      content: typeof msg.content === 'string' ? msg.content :
        (Array.isArray(msg.content) ? msg.content.map(c => c.text || '').join('') : ''),
      annotations: msg.annotations || {
        codeReplacements: [],
        toolCalls: [],
        completedToolCalls: [],
        thinking: '',
        stopStreaming: false,
        actionPlan: '',
        cursorLineNumber: null,
        cursorLineContent: null,
        currentFilePath: null,
        filesToLastDiffs: null,
        mentionedFiles: null,
        tokenUsage: null,
        completion_time: null,
        notification: null
      }
    }));

    // Determine Sweep model ID with thinking suffix
    // Sweep API uses format like "claude-sonnet-4-6" or "claude-sonnet-4-6:thinking"
    let sweepModel = model || 'sweep';
    const hasThinking = body.thinking?.type === 'enabled' || body.thinking?.type === 'adaptive'
      || body.reasoning_effort;
    if (hasThinking && !sweepModel.includes(':thinking')) {
      sweepModel = `${sweepModel}:thinking`;
    }

    return {
      debug_info: this._debugInfo,
      device_id: this.getDeviceId(),
      repo_name: body.repo_name || 'local/cli-repo',
      branch: body.branch || '',
      model: sweepModel,
      messages,
      main_snippets: body.main_snippets || [],
      reference_repo_snippets: body.reference_repo_snippets || []
    };
  }

  async execute(options) {
    const { model, body, stream, credentials, signal, log, proxyOptions } = options;
    const result = await super.execute(options);
    const { response } = result;

    // Sweep always returns JSON Patch stream format, even for non-streaming requests.
    // We must always convert it to a readable format.
    if (response.ok && response.body) {
      if (stream) {
        // Streaming: convert JSON Patch to SSE stream
        const sseStream = this.convertPatchToSSE(response.body, model, stream);
        const modifiedResponse = new Response(sseStream, {
          status: response.status,
          headers: {
            ...Object.fromEntries(response.headers.entries()),
            "Content-Type": "text/event-stream"
          }
        });
        return { ...result, response: modifiedResponse };
      } else {
        // Non-streaming: collect full content from JSON Patch and return as JSON
        const jsonResult = await this.collectPatchToJson(response.body, model);
        const modifiedResponse = new Response(JSON.stringify(jsonResult), {
          status: response.status,
          headers: {
            "Content-Type": "application/json"
          }
        });
        return { ...result, response: modifiedResponse };
      }
    }

    return result;
  }

  /**
   * Collect full content from JSON Patch stream and return as OpenAI chat completion JSON.
   * Used for non-streaming requests where Sweep still returns JSON Patch format.
   */
  async collectPatchToJson(body, model) {
    const decoder = new TextDecoder();
    const reader = body.getReader();
    let buffer = "";
    let content = "";
    let usage = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // Parse JSON Patch objects from buffer
        let processedUntil = 0;
        while (processedUntil < buffer.length) {
          let patches = null;
          let jsonEnd = -1;

          try {
            const testJson = buffer.substring(processedUntil);
            patches = JSON.parse(testJson);
            if (!Array.isArray(patches)) patches = [patches];
            jsonEnd = buffer.length;
          } catch {
            for (let i = processedUntil + 1; i < buffer.length; i++) {
              try {
                const partial = buffer.substring(processedUntil, i);
                patches = JSON.parse(partial);
                if (!Array.isArray(patches)) patches = [patches];
                jsonEnd = i;
                break;
              } catch {
                // Continue searching
              }
            }
          }

          if (patches && jsonEnd > processedUntil) {
            for (const patch of patches) {
              if (patch.path && patch.path.includes('annotations')) continue;

              if (patch.value) {
                if (typeof patch.value === 'string') {
                  content = patch.value;
                } else if (patch.value.content) {
                  content = patch.value.content;
                } else if (patch.value.message?.content) {
                  content = patch.value.message.content;
                } else if (patch.value.text) {
                  content = patch.value.text;
                } else if (patch.value.data?.content) {
                  content = patch.value.data.content;
                }

                // Extract usage if present
                if (patch.value.annotations?.tokenUsage) {
                  usage = patch.value.annotations.tokenUsage;
                }
              }

              // Check for content path patches
              if (patch.path && patch.path.includes('content') && typeof patch.value === 'string') {
                content = patch.value;
              }
            }
            buffer = buffer.substring(jsonEnd);
            processedUntil = 0;
          } else {
            break;
          }
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }

    const messageId = `chatcmpl-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);

    return {
      id: messageId,
      object: "chat.completion",
      created,
      model: model || "sweep",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content
        },
        finish_reason: "stop"
      }],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    };
  }

  convertPatchToSSE(body, model, stream) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let content = "";
    let messageId = `chatcmpl-${Date.now()}`;
    let created = Math.floor(Date.now() / 1000);
    let reader;
    let hasStarted = false;
    let finalSent = false;

    console.log(`[sweep-exec] convertPatchToSSE: stream=${stream}`);

    return new ReadableStream({
      async start(controller) {
        console.log(`[sweep-exec] Creating reader from body type: ${body?.constructor?.name}, body valid: ${!!body}`);
        reader = body.getReader();
        console.log(`[sweep-exec] Reader created: ${reader}`);
        let buffer = "";

        try {
          while (true) {
            const { done, value } = await reader.read();
            console.log(`[sweep-exec] Read: done=${done}, value len=${value?.length || 0}`);
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            console.log(`[sweep-exec] Buffer after decode: "${buffer.substring(0, 200)}..." (len=${buffer.length})`);

            // Sweep returns multiple JSON objects concatenated without newlines
            // Try to parse one JSON object at a time from the buffer
            let processedUntil = 0;
            while (processedUntil < buffer.length) {
              // Try to find a valid JSON object
              let patches = null;
              let jsonEnd = -1;

              try {
                // Try parsing from current position
                const testJson = buffer.substring(processedUntil);
                patches = JSON.parse(testJson);
                if (!Array.isArray(patches)) patches = [patches];
                jsonEnd = buffer.length; // Parsed to end of buffer
                console.log(`[sweep-exec] Parsed ${patches.length} patches to end of buffer`);
              } catch (e) {
                // Can't parse to end, try to find where one JSON ends
                const searchStart = processedUntil;
                for (let i = searchStart + 1; i < buffer.length; i++) {
                  try {
                    const partial = buffer.substring(searchStart, i);
                    patches = JSON.parse(partial);
                    if (!Array.isArray(patches)) patches = [patches];
                    jsonEnd = i;
                    console.log(`[sweep-exec] Found complete JSON at position ${i}`);
                    break;
                  } catch {
                    // Continue searching
                  }
                }
              }

              if (patches && jsonEnd > processedUntil) {
                // Process the parsed patches
                for (const patch of patches) {
                  console.log(`[sweep-exec] Patch: op=${patch.op}, path=${patch.path}, hasValue=${!!patch.value}`);
                  if (patch.value) {
                    console.log(`[sweep-exec] patch.value keys: ${Object.keys(patch.value).join(', ')}`);
                    console.log(`[sweep-exec] patch.value.content: "${String(patch.value?.content || '').substring(0, 100)}"`);
                  }

                  let newContent = "";
                  let isComplete = false;

                  if (patch.value) {
                    if (typeof patch.value === 'string') {
                      newContent = patch.value;
                    } else if (patch.value.content) {
                      newContent = patch.value.content;
                    } else if (patch.value.message?.content) {
                      newContent = patch.value.message.content;
                    } else if (patch.value.text) {
                      newContent = patch.value.text;
                    } else if (patch.value.data?.content) {
                      newContent = patch.value.data.content;
                    }

                    if (patch.value.annotations?.notification?.type === 'complete' ||
                        patch.value.annotations?.stopStreaming === true ||
                        patch.value.annotations?.stopStreaming === 'stop' ||
                        patch.value.stopStreaming === true ||
                        patch.value.stopStreaming === 'stop' ||
                        patch.op === 'remove') {
                      isComplete = true;
                    }
                  }

                  // Skip patches that only update annotations (not actual content)
                  if (patch.path && patch.path.includes('annotations')) {
                    console.log(`[sweep-exec] Skipping annotation-only patch`);
                    continue;
                  }

                  if (patch.path && patch.path.includes('content')) {
                    const contentMatch = patch.path.match(/\/content[^\/]*$/);
                    if (contentMatch && typeof patch.value === 'string') {
                      newContent = patch.value;
                    }
                  }

                  console.log(`[sweep-exec] Extracted content: "${newContent.substring(0, 100)}...", isComplete=${isComplete}`);

                  if (newContent && newContent.length > content.length) {
                    const diff = newContent.slice(content.length);
                    hasStarted = true;

                    const chunk = {
                      id: messageId,
                      object: "chat.completion.chunk",
                      created,
                      model: model || "sweep",
                      choices: [{
                        index: 0,
                        delta: { content: diff },
                        finish_reason: null
                      }]
                    };

                    const sseData = `data: ${JSON.stringify(chunk)}\n\n`;
                    console.log(`[sweep-exec] Sending chunk with ${diff.length} chars`);
                    controller.enqueue(encoder.encode(sseData));
                    content = newContent;
                  }

                  if (isComplete && !finalSent) {
                    const finalChunk = {
                      id: messageId,
                      object: "chat.completion.chunk",
                      created,
                      model: model || "sweep",
                      choices: [{
                        index: 0,
                        delta: {},
                        finish_reason: "stop"
                      }]
                    };
                    console.log(`[sweep-exec] Sending final chunk`);
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
                    finalSent = true;
                  }
                }

                // Remove processed portion from buffer
                buffer = buffer.substring(jsonEnd);
                processedUntil = 0;
              } else {
                // Can't find a complete JSON, wait for more data
                break;
              }
            }
          }

          // Ensure we send something if no content was sent
          if (!hasStarted && !finalSent && content) {
            console.log(`[sweep-exec] No content received, sending empty response`);
            const emptyChunk = {
              id: messageId,
              object: "chat.completion.chunk",
              created,
              model: model || "sweep",
              choices: [{
                index: 0,
                delta: { content: content || "" },
                finish_reason: content ? "stop" : null
              }]
            };
            if (content) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(emptyChunk)}\n\n`));
            }
            const finalChunk = {
              id: messageId,
              object: "chat.completion.chunk",
              created,
              model: model || "sweep",
              choices: [{
                index: 0,
                delta: {},
                finish_reason: "stop"
              }]
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
          } else if (!finalSent) {
            // Send final chunk with finish_reason if not already sent
            // Note: [DONE] sentinel is sent by the passthrough stream handler,
            // so we only need the finish_reason chunk here, not [DONE]
            const finalChunk = {
              id: messageId,
              object: "chat.completion.chunk",
              created,
              model: model || "sweep",
              choices: [{
                index: 0,
                delta: {},
                finish_reason: "stop"
              }]
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
          }

          console.log(`[sweep-exec] Stream complete, total content: ${content.length} chars`);
          controller.close();
        } catch (error) {
          console.log(`[sweep-exec] Stream error: ${error.message}`);
          controller.error(error);
        }
      },

      cancel() {
        console.log(`[sweep-exec] Stream cancelled`);
        try { reader.cancel(); } catch {}
      }
    });
  }
}

export default SweepExecutor;