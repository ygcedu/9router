/**
 * AWS Event Stream Parser for Amazon Q responses
 * Parses binary event stream format and converts to SSE
 */

/**
 * Parse AWS Event Stream headers
 */
function parseEventHeaders(headerData) {
  const headers = {};
  let offset = 0;

  while (offset < headerData.length) {
    if (offset >= headerData.length) break;

    // Read header name length
    const nameLength = headerData[offset];
    offset += 1;

    if (offset + nameLength > headerData.length) break;

    // Read header name
    const name = headerData.slice(offset, offset + nameLength).toString('utf-8');
    offset += nameLength;

    if (offset >= headerData.length) break;

    // Read value type
    const valueType = headerData[offset];
    offset += 1;

    // Parse value based on type
    let value;
    if (valueType === 7) {
      // String type
      if (offset + 2 > headerData.length) break;
      const valueLength = headerData.readUInt16BE(offset);
      offset += 2;

      if (offset + valueLength > headerData.length) break;
      value = headerData.slice(offset, offset + valueLength).toString('utf-8');
      offset += valueLength;
    } else if (valueType === 6) {
      // Byte array
      if (offset + 2 > headerData.length) break;
      const valueLength = headerData.readUInt16BE(offset);
      offset += 2;

      if (offset + valueLength > headerData.length) break;
      value = headerData.slice(offset, offset + valueLength);
      offset += valueLength;
    } else {
      // Skip unknown types
      break;
    }

    headers[name] = value;
  }

  return headers;
}

/**
 * Parse a single AWS Event Stream message
 */
function parseEventMessage(data) {
  if (data.length < 16) return null;

  try {
    // Read message structure
    const totalLength = data.readUInt32BE(0);
    const headersLength = data.readUInt32BE(4);
    const preludeCrc = data.readUInt32BE(8);

    if (data.length < totalLength) return null;

    // Extract headers
    const headersData = data.slice(12, 12 + headersLength);
    const headers = parseEventHeaders(headersData);

    // Extract payload
    const payloadStart = 12 + headersLength;
    const payloadEnd = totalLength - 4; // Exclude message CRC
    const payloadData = data.slice(payloadStart, payloadEnd);

    let payload = null;
    if (payloadData.length > 0) {
      try {
        payload = JSON.parse(payloadData.toString('utf-8'));
      } catch (e) {
        payload = payloadData;
      }
    }

    return {
      headers,
      payload,
      totalLength
    };
  } catch (error) {
    console.error('Failed to parse event message:', error);
    return null;
  }
}

/**
 * Extract event information from parsed message
 */
function extractEventInfo(message) {
  const headers = message.headers || {};
  const payload = message.payload;

  const eventType = headers[':event-type'] || headers['event-type'];
  const contentType = headers[':content-type'] || headers['content-type'];
  const messageType = headers[':message-type'] || headers['message-type'];

  return {
    eventType,
    contentType,
    messageType,
    payload
  };
}

/**
 * Extract text content from Amazon Q event payload
 */
function extractTextFromPayload(payload) {
  if (!payload) return null;

  // Try different payload structures
  const paths = [
    ['assistantResponseEvent', 'content'],
    ['assistantMessage', 'message', 'content'],
    ['message', 'delta', 'content'],
    ['delta', 'data'],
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

/**
 * Parse AWS Event Stream and yield events
 */
export async function* parseAmazonQStream(readableStream) {
  const reader = readableStream.getReader();
  let buffer = Buffer.alloc(0);

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      // Append to buffer
      buffer = Buffer.concat([buffer, Buffer.from(value)]);

      // Parse messages from buffer
      while (buffer.length >= 12) {
        let totalLength;
        try {
          totalLength = buffer.readUInt32BE(0);
        } catch (e) {
          break;
        }

        if (buffer.length < totalLength) break;

        // Extract message
        const messageData = buffer.slice(0, totalLength);
        buffer = buffer.slice(totalLength);

        // Parse message
        const message = parseEventMessage(messageData);
        if (message) {
          const eventInfo = extractEventInfo(message);
          if (eventInfo.eventType && eventInfo.payload) {
            yield {
              type: eventInfo.eventType,
              payload: eventInfo.payload
            };
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Convert Amazon Q events to Claude SSE format
 */
export async function* convertAmazonQToClaudeSSE(amazonQStream, model = 'claude-sonnet-4.5') {
  let conversationId = null;
  let contentBlockIndex = -1;
  let messageStartSent = false;
  let contentBlockStartSent = false;
  let outputTokens = 0;

  try {
    for await (const event of amazonQStream) {
      const { type, payload } = event;

      // Initial response - send message_start
      if (type === 'initial-response' && !messageStartSent) {
        conversationId = payload.conversationId || crypto.randomUUID();

        yield `event: message_start\n`;
        yield `data: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: conversationId,
            type: 'message',
            role: 'assistant',
            content: [],
            model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        })}\n\n`;

        messageStartSent = true;
        yield `event: ping\ndata: {"type":"ping"}\n\n`;
      }

      // Assistant response event - send content deltas
      if (type === 'assistantResponseEvent') {
        const text = extractTextFromPayload(payload);

        if (text) {
          // Start content block if not started
          if (!contentBlockStartSent) {
            contentBlockIndex += 1;
            yield `event: content_block_start\n`;
            yield `data: ${JSON.stringify({
              type: 'content_block_start',
              index: contentBlockIndex,
              content_block: { type: 'text', text: '' }
            })}\n\n`;
            contentBlockStartSent = true;
          }

          // Send content delta
          yield `event: content_block_delta\n`;
          yield `data: ${JSON.stringify({
            type: 'content_block_delta',
            index: contentBlockIndex,
            delta: { type: 'text_delta', text }
          })}\n\n`;

          outputTokens += Math.ceil(text.length / 4); // Rough token estimate
        }
      }

      // Complete response - send message_stop
      if (type === 'complete-response' || type === 'messageComplete') {
        // Close content block if open
        if (contentBlockStartSent) {
          yield `event: content_block_stop\n`;
          yield `data: ${JSON.stringify({
            type: 'content_block_stop',
            index: contentBlockIndex
          })}\n\n`;
        }

        // Send message_delta
        yield `event: message_delta\n`;
        yield `data: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: outputTokens }
        })}\n\n`;

        // Send message_stop
        yield `event: message_stop\n`;
        yield `data: ${JSON.stringify({
          type: 'message_stop'
        })}\n\n`;
      }
    }
  } catch (error) {
    console.error('Error converting Amazon Q stream:', error);
    throw error;
  }
}
