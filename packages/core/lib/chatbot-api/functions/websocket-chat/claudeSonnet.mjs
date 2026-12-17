/** Streams one chat answer from Bedrock and reads it into text, citations and the stop reason. */

import { BedrockRuntimeClient, InvokeModelWithResponseStreamCommand } from "@aws-sdk/client-bedrock-runtime";

// Sonnet 5.5 rejects thinking "disabled"; between_tools is its lowest setting. With
// between_tools the effort must not change within a conversation, so every request uses it.
const THINKING = { type: "between_tools" };
const OUTPUT_CONFIG = { effort: "medium" };


export default class ClaudeModel {
  constructor() {
    this.client = new BedrockRuntimeClient({
      region: process.env.AWS_REGION || 'us-east-1',
    });
    this.modelId = process.env.SONNET_MODEL_ID;
  }

  /**
   * Reads a response stream into API-ready assistant content blocks, in stream order.
   * Only text deltas of text blocks reach onText. Text blocks that follow each other are one answer split at its
   * citations, so they join as written; text after a thinking or tool block starts after a blank line. Thinking
   * blocks are kept whole (text + signature) so the tool loop can send them back unchanged.
   *
   * @param {AsyncIterable} stream - The Bedrock response stream.
   * @param {function(string): Promise<void>} onText - Called with each answer text delta.
   * @returns {Promise<{content: Array, citations: Array<{citation: object, from: number, at: number}>, stopReason: string|undefined, stopDetails: object|undefined}>}
   *   `from` and `at` are where the cited text block starts and ends in the text passed to onText; `at` is before any trailing whitespace.
   */
  async readStream(stream, onText) {
    const content = [];
    const toolJson = new Map();
    const blockStart = new Map();
    const pending = [];
    let current = null;
    let emitted = 0;
    let stopReason;
    let stopDetails;

    const emit = async (text) => {
      emitted += text.length;
      await onText(text);
    };

    const start = (block) => {
      current = block;
      content.push(block);
      return block;
    };

    for await (const event of stream) {
      const chunk = JSON.parse(new TextDecoder().decode(event.chunk.bytes));
      if (chunk.type == "content_block_start") {
        const block = start({ ...chunk.content_block });
        if (block.type == "tool_use") toolJson.set(block, "");
      } else if (chunk.type == "content_block_delta") {
        const delta = chunk.delta;
        if (delta.type == "text_delta") {
          const block = current?.type == "text" ? current : start({ type: "text", text: "" });
          if (delta.text && !block.text && !blockStart.has(block)) {
            const before = content.slice(0, content.indexOf(block));
            const lastText = before.findLastIndex((b) => b.type == "text" && b.text);
            if (lastText != -1 && before.slice(lastText + 1).some((b) => b.type != "text")) await emit("\n\n");
            blockStart.set(block, emitted);
          }
          block.text = (block.text || "").concat(delta.text);
          await emit(delta.text);
        } else if (delta.type == "citations_delta" && current?.type == "text") {
          (current.citations ??= []).push(delta.citation);
          pending.push({ block: current, citation: delta.citation });
        } else if (delta.type == "thinking_delta") {
          const block = current?.type == "thinking" ? current : start({ type: "thinking", thinking: "", signature: "" });
          block.thinking = (block.thinking || "").concat(delta.thinking);
        } else if (delta.type == "signature_delta" && current?.type == "thinking") {
          current.signature = (current.signature || "").concat(delta.signature);
        } else if (delta.type == "input_json_delta" && toolJson.has(current)) {
          toolJson.set(current, toolJson.get(current).concat(delta.partial_json));
        }
      } else if (chunk.type == "content_block_stop") {
        current = null;
      } else if (chunk.type == "message_delta" && chunk.delta?.stop_reason) {
        stopReason = chunk.delta.stop_reason;
        stopDetails = chunk.delta.stop_details;
        break;
      }
    }

    for (const [block, raw] of toolJson) {
      if (!raw) {
        block.input ??= {};
        continue;
      }
      try {
        block.input = JSON.parse(raw);
      } catch (e) {
        console.error(`Failed to parse tool input for ${block.id}: ${JSON.stringify(raw)}`, e);
        block.input = { query: "" };
      }
    }

    const citations = pending.map(({ block, citation }) => ({
      citation,
      from: blockStart.get(block) ?? emitted,
      at: (blockStart.get(block) ?? emitted) + (block.text || "").trimEnd().length,
    }));

    // The API rejects empty or whitespace-only text blocks when they are sent back.
    return {
      content: content.filter((b) => b.type != "text" || (b.text || "").trim()),
      citations,
      stopReason,
      stopDetails,
    };
  }

  /**
   * Invokes the model with a payload and returns a streamed response.
   * 
   * @param {string|Array<object>} system - The system prompt, as text or content blocks.
   * @param {Array} history - The messages.
   * @returns {ReadableStream} - The response stream.
   */
  async getStreamedResponse(system, history) {
    const payload = {
      "anthropic_version": "bedrock-2023-05-31",
      "system": system,
      "max_tokens": 8192,
      "messages": history,
      "thinking": THINKING,
      "output_config": OUTPUT_CONFIG,
    };

    const command = new InvokeModelWithResponseStreamCommand({ body: JSON.stringify(payload), contentType: 'application/json', modelId: this.modelId });
    const apiResponse = await this.client.send(command);
    return apiResponse.body;
  }
}
