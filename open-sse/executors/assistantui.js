import { randomUUID } from "crypto";
import { BaseExecutor } from "./base.js";

const ASSISTANT_UI_BASE_URL = "https://www.assistant-ui.com/api/doc/chat";

/**
 * AssistantUI Executor - handles assistant-ui.com API
 * Uses custom JSON stream protocol, converts to SSE
 */
export class AssistantUIExecutor extends BaseExecutor {
  constructor() {
    super("assistantui", {
      baseUrl: ASSISTANT_UI_BASE_URL,
      headers: {}
    });
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    return ASSISTANT_UI_BASE_URL;
  }

  buildHeaders(credentials, stream = true) {
    return {
      "accept": "*/*",
      "accept-language": "zh,en-US;q=0.9,en;q=0.8,zh-CN;q=0.7",
      "cache-control": "no-cache",
      "content-type": "application/json",
      "origin": "https://www.assistant-ui.com",
      "pragma": "no-cache",
      "priority": "u=1, i",
      "sec-ch-ua": '"Google Chrome";v="147", "Not.A/Brand";v="8", "Chromium";v="147"',
      "sec-ch-ua-mobile": "?0",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin"
    };
  }

  transformRequest(model, body, stream, credentials) {
    const messages = (body.messages || []).map(msg => {
      let content = msg.content;
      if (typeof content === 'string') {
        return {
          role: msg.role,
          parts: [{ type: "text", text: content }],
          metadata: { custom: {} },
          id: msg.id || randomUUID()
        };
      } else if (Array.isArray(content)) {
        return {
          role: msg.role,
          parts: content.map(c => {
            if (c.type === "text") return c;
            if (c.type === "image_url") {
              return { type: "image_url", image_url: c.image_url };
            }
            return { type: "text", text: String(c.text || c) };
          }),
          metadata: { custom: {} },
          id: msg.id || randomUUID()
        };
      }
      return {
        role: msg.role,
        parts: [{ type: "text", text: String(content || "") }],
        metadata: { custom: {} },
        id: msg.id || randomUUID()
      };
    });

    return {
      system: body.system || "",
      config: {
        modelName: model || "openai/gpt-5.4-nano"
      },
      tools: {},
      id: "DEFAULT_THREAD_ID",
      messages,
      trigger: "submit-message",
      metadata: {}
    };
  }

  async execute(options) {
    const { model, body, stream } = options;
    const result = await super.execute(options);

    // If response is not ok, return as-is for error handling
    if (!result.response.ok) {
      return result;
    }

    // Convert response to SSE stream format
    if (stream && result.response.body) {
      try {
        const sseStream = this.convertToSSE(result.response.body, model);
        const modifiedResponse = new Response(sseStream, {
          status: result.response.status,
          headers: {
            ...Object.fromEntries(result.response.headers.entries()),
            "Content-Type": "text/event-stream"
          }
        });
        return { ...result, response: modifiedResponse };
      } catch (convError) {
        console.log("[assistantui] convertToSSE error:", convError.message);
        // Return original response if conversion fails
        return result;
      }
    }

    return result;
  }

  convertToSSE(body, model) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let content = "";
    let messageId = `chatcmpl-${Date.now()}`;
    let created = Math.floor(Date.now() / 1000);
    let reader;
    let finalSent = false;
    let stepCount = 0;

    return new ReadableStream({
      async start(controller) {
        reader = body.getReader();
        let buffer = "";

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;

            buffer += decoder.decode(value, { stream: true });

            // AssistantUI returns newline-delimited JSON with text-delta events
            const lines = buffer.split('\n');
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.trim() || !line.startsWith('data:')) continue;

              try {
                const dataStr = line.slice(5).trim();
                const data = JSON.parse(dataStr);
                let newDelta = "";
                let isComplete = false;

                // Handle text-delta events (main content)
                if (data.type === 'text-delta' && data.delta) {
                  newDelta = data.delta;
                  stepCount++;
                }
                // Handle text-stop or message-step events
                else if (data.type === 'text-stop' || data.type === 'message-stop' || data.type === 'end-step') {
                  isComplete = true;
                }
                // Handle end event
                else if (data.type === 'end') {
                  isComplete = true;
                }

                // Send incremental content
                if (newDelta) {
                  const chunk = {
                    id: messageId,
                    object: "chat.completion.chunk",
                    created,
                    model: model || "assistantui",
                    choices: [{
                      index: 0,
                      delta: { content: newDelta },
                      finish_reason: null
                    }]
                  };
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                  content += newDelta;
                }

                if (isComplete && !finalSent) {
                  const finalChunk = {
                    id: messageId,
                    object: "chat.completion.chunk",
                    created,
                    model: model || "assistantui",
                    choices: [{
                      index: 0,
                      delta: {},
                      finish_reason: "stop"
                    }]
                  };
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
                  finalSent = true;
                }
              } catch {
                // Not JSON
              }
            }
          }

          // Handle remaining buffer
          if (buffer.trim() && !finalSent) {
            try {
              const data = JSON.parse(buffer);
              if (data.delta) {
                const chunk = {
                  id: messageId,
                  object: "chat.completion.chunk",
                  created,
                  model: model || "assistantui",
                  choices: [{
                    index: 0,
                    delta: { content: data.delta },
                    finish_reason: null
                  }]
                };
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              }
            } catch {}
          }

          if (!finalSent) {
            const finalChunk = {
              id: messageId,
              object: "chat.completion.chunk",
              created,
              model: model || "assistantui",
              choices: [{
                index: 0,
                delta: {},
                finish_reason: "stop"
              }]
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
          }

          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch (error) {
          console.log("[assistantui] Stream error:", error.message);
          controller.error(error);
        }
      },

      cancel() {
        try { reader?.cancel(); } catch {}
      }
    });
  }
}

export default AssistantUIExecutor;