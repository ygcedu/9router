import crypto from "crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { parseAmazonQStream, convertAmazonQToClaudeSSE } from "../utils/amazonqStream.js";

const AMAZON_Q_URL = "https://q.us-east-1.amazonaws.com/";
const USER_AGENT = "aws-sdk-rust/1.3.9 ua/2.1 api/codewhispererstreaming/0.1.11582 os/windows lang/rust/1.87.0 md/appVersion-1.19.4 app/AmazonQ-For-CLI";
const X_AMZ_USER_AGENT = "aws-sdk-rust/1.3.9 ua/2.1 api/codewhispererstreaming/0.1.11582 os/windows lang/rust/1.87.0 m/F app/AmazonQ-For-CLI";

// Model mapping: Claude model names to Amazon Q model IDs
const MODEL_MAP = {
  "claude-sonnet-4": "claude-sonnet-4",
  "claude-sonnet-4-20250514": "claude-sonnet-4",
  "claude-sonnet-4.5": "claude-sonnet-4.5",
  "claude-sonnet-4-5-20250929": "claude-sonnet-4.5",
  "claude-3-5-sonnet-20241022": "claude-sonnet-4.5",
  "claude-3-5-sonnet-20240620": "claude-sonnet-4.5",
  "claude-haiku-4.5": "claude-haiku-4.5",
  "claude-haiku-4-5-20251001": "claude-haiku-4.5",
  "claude-opus-4.5": "claude-opus-4.5",
  "claude-opus-4-5-20251101": "claude-opus-4.5",
};

const DEFAULT_MODEL = "claude-sonnet-4.5";

function mapModelName(model) {
  const normalized = model.toLowerCase();
  return MODEL_MAP[normalized] || DEFAULT_MODEL;
}

function getCurrentTimestamp() {
  const now = new Date();
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' });
  const iso = now.toISOString();
  return `${weekday}, ${iso}`;
}

function convertMessagesToText(messages) {
  const lines = [];
  for (const msg of messages) {
    const role = msg.role || "user";
    let content = msg.content || "";

    if (Array.isArray(content)) {
      const parts = [];
      for (const block of content) {
        if (block.type === "text" && block.text) {
          parts.push(block.text);
        } else if (typeof block === "string") {
          parts.push(block);
        }
      }
      content = parts.join("\n");
    }

    lines.push(`${role}:\n${content}`);
  }
  return lines.join("\n\n");
}

/**
 * Amazon Q Executor - handles Amazon Q Developer API
 */
export class AmazonQExecutor extends BaseExecutor {
  constructor() {
    super("amazonq", PROVIDERS.amazonq || {
      baseUrl: AMAZON_Q_URL,
      headers: {}
    });
  }

  buildUrl() {
    return AMAZON_Q_URL;
  }

  buildHeaders(credentials, stream = true) {
    const headers = {
      "Content-Type": "application/x-amz-json-1.0",
      "x-amz-target": "AmazonCodeWhispererStreamingService.GenerateAssistantResponse",
      "user-agent": USER_AGENT,
      "x-amz-user-agent": X_AMZ_USER_AGENT,
      "x-amzn-codewhisperer-optout": "false",
      "amz-sdk-request": "attempt=1; max=3",
      "amz-sdk-invocation-id": crypto.randomUUID(),
    };

    if (credentials.accessToken) {
      headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      console.log(`[AmazonQ] Using accessToken: ${credentials.accessToken.substring(0, 20)}...`);
    } else {
      console.log(`[AmazonQ] WARNING: No accessToken found in credentials`);
    }

    return headers;
  }

  transformRequest(model, body, stream, credentials) {
    const mappedModel = mapModelName(model);
    const conversationId = crypto.randomUUID();

    // Extract messages
    const messages = body.messages || [];
    const systemMessage = body.system || "";

    // Convert messages to text format
    const historyText = convertMessagesToText(messages);

    // Format content with required special tags
    let content = "---\nCONTEXT ENTRY BEGIN\n---\n[]\n---\nCONTEXT ENTRY END\n---\n\n---\nUSER MESSAGE BEGIN\n---\n" + historyText + "\n---\nUSER MESSAGE END\n---";

    // Build Amazon Q request payload
    const payload = {
      conversationState: {
        chatTriggerType: "MANUAL",
        conversationId,
        currentMessage: {
          userInputMessage: {
            content: content,
            modelId: mappedModel,
            origin: "KIRO_CLI",
            userInputMessageContext: {
              envState: {
                currentWorkingDirectory: "C:\\Users\\admin",
                operatingSystem: "windows"
              },
              tools: []
            }
          }
        },
        history: systemMessage ? [
          {
            userInputMessage: {
              content: `--- CONTEXT ENTRY BEGIN ---\n${systemMessage}\n--- CONTEXT ENTRY END ---`,
              origin: "KIRO_CLI",
              userInputMessageContext: {
                envState: {
                  currentWorkingDirectory: "C:\\Users\\admin",
                  operatingSystem: "windows"
                }
              }
            }
          }
        ] : []
      }
    };

    return payload;
  }

  async refreshCredentials(credentials, log) {
    const clientId = credentials.providerSpecificData?.clientId || credentials.clientId;
    const clientSecret = credentials.providerSpecificData?.clientSecret || credentials.clientSecret;

    // Amazon Q uses refresh tokens via AWS OIDC
    if (!credentials.refreshToken || !clientId || !clientSecret) {
      return null;
    }

    try {
      const { refreshToken } = await import("../../src/lib/oauth/services/amazonq.js");
      const result = await refreshToken(
        clientId,
        clientSecret,
        credentials.refreshToken
      );

      return {
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        expiresAt: new Date(Date.now() + (result.expiresIn || 3600) * 1000).toISOString()
      };
    } catch (error) {
      log?.error?.("REFRESH_FAILED", error.message);
      return null;
    }
  }

  needsRefresh(credentials) {
    if (!credentials.expiresAt) return false;
    const expiresAtMs = new Date(credentials.expiresAt).getTime();
    // Refresh 5 minutes before expiry
    return expiresAtMs - Date.now() < 5 * 60 * 1000;
  }

  /**
   * Override execute to convert Amazon Q binary stream to SSE
   */
  async execute(options) {
    const { model, body, stream, credentials, signal, log, proxyOptions } = options;

    // Call parent execute to get the response
    const result = await super.execute(options);
    const { response, url, headers, transformedBody } = result;

    // Amazon Q always returns binary EventStream, even for non-streaming requests
    // We need to convert it to the expected format
    if (response.ok && response.body) {
      const originalBody = response.body;

      if (stream) {
        // Streaming mode: convert to SSE
        const sseStream = new ReadableStream({
          async start(controller) {
            const encoder = new TextEncoder();

            try {
              // Parse Amazon Q binary stream
              const amazonQEvents = parseAmazonQStream(originalBody);

              // Convert to Claude SSE format
              const sseGenerator = convertAmazonQToClaudeSSE(amazonQEvents, model);

              // Write SSE chunks to controller
              for await (const sseChunk of sseGenerator) {
                controller.enqueue(encoder.encode(sseChunk));
              }

              controller.close();
            } catch (error) {
              log?.error?.("STREAM_CONVERT", `Failed to convert Amazon Q stream: ${error.message}`);
              controller.error(error);
            }
          },

          cancel() {
            // Clean up if stream is cancelled
            try {
              originalBody.cancel();
            } catch (e) {
              // Ignore cancel errors
            }
          }
        });

        // Return modified response with SSE stream
        const modifiedResponse = new Response(sseStream, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        });

        return {
          response: modifiedResponse,
          url,
          headers,
          transformedBody
        };
      } else {
        // Non-streaming mode: collect all text and return as JSON
        try {
          const amazonQEvents = parseAmazonQStream(originalBody);
          let fullText = "";

          for await (const event of amazonQEvents) {
            if (event.type === "assistantResponseEvent" && event.payload) {
              // Extract text from payload using the same logic as streaming
              const text = extractTextFromPayload(event.payload);
              if (text) {
                fullText += text;
              }
            }
          }

          // Helper function to extract text from Amazon Q payload
          function extractTextFromPayload(payload) {
            if (!payload) return null;
            const paths = [
              ['assistantResponseEvent', 'content'],
              ['content'],
              ['text']
            ];
            for (const path of paths) {
              let current = payload;
              let found = true;
              for (const key of path) {
                if (current && typeof current === 'object' && key in current) {
                  current = current[key];
                } else {
                  found = false;
                  break;
                }
              }
              if (found && typeof current === 'string' && current) {
                return current;
              }
            }
            return null;
          }

          // Return Claude-compatible JSON response
          const jsonResponse = {
            id: `msg_${crypto.randomUUID()}`,
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: fullText }],
            model: model,
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: 0,
              output_tokens: 0
            }
          };

          const modifiedResponse = new Response(JSON.stringify(jsonResponse), {
            status: response.status,
            statusText: response.statusText,
            headers: {
              ...Object.fromEntries(response.headers.entries()),
              "content-type": "application/json"
            }
          });

          return {
            response: modifiedResponse,
            url,
            headers,
            transformedBody
          };
        } catch (error) {
          log?.error?.("PARSE_BINARY", `Failed to parse Amazon Q binary response: ${error.message}`);
          // Return original response on error
          return result;
        }
      }
    }

    return result;
  }
}

export default AmazonQExecutor;
