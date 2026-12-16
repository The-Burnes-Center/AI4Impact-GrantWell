import { describe, expect, it } from "vitest";
import { CHAT_ERROR_MESSAGE, chatErrorText, isGatewayErrorFrame, parseChatHistory } from "./utils";
import { ChatBotMessageType } from "./types";
import type { ChatHistoryEntry } from "../../common/types/document";

describe("isGatewayErrorFrame", () => {
  it("matches API Gateway's own error frames", () => {
    expect(
      isGatewayErrorFrame('{"message": "Endpoint request timed out", "connectionId":"abc=", "requestId":"r-1"}'),
    ).toBe(true);
    expect(isGatewayErrorFrame('{"message":"Internal server error","connectionId":"abc=","requestId":"r-2"}')).toBe(true);
  });

  it("leaves answer text, sources and other frames alone", () => {
    expect(isGatewayErrorFrame("The deadline is March 1.")).toBe(false);
    expect(isGatewayErrorFrame('[{"title":"NOFO","uri":"s3://b/k"}]')).toBe(false);
    expect(isGatewayErrorFrame('{"message":"hi"}')).toBe(false);
    expect(isGatewayErrorFrame("{ not json")).toBe(false);
    expect(isGatewayErrorFrame(undefined)).toBe(false);
  });
});

describe("chatErrorText", () => {
  it("shows the message after the error sentinel, without the sentinel", () => {
    expect(chatErrorText("<!ERROR!>: Something went wrong while answering. Try again in a moment.")).toBe(
      "Something went wrong while answering. Try again in a moment.",
    );
  });

  it("falls back to a plain message when the frame carries no text", () => {
    expect(chatErrorText("<!ERROR!>:")).toBe(CHAT_ERROR_MESSAGE);
    expect(chatErrorText("<!ERROR!>:   ")).toBe(CHAT_ERROR_MESSAGE);
  });
});

describe("parseChatHistory", () => {
  it("turns each stored turn into a user message and an answer, skipping the empty greeting question", () => {
    const history: ChatHistoryEntry[] = [
      { user: "", chatbot: "Hi, ask me about this grant.", metadata: "" },
      { user: "When is it due?", chatbot: "March 1.", metadata: '{"Sources":[{"title":"NOFO","uri":"s3://b/k"}],"Citations":[]}' },
    ];
    expect(parseChatHistory(history)).toEqual([
      { type: ChatBotMessageType.AI, content: "Hi, ask me about this grant.", metadata: {} },
      { type: ChatBotMessageType.Human, content: "When is it due?", metadata: {} },
      { type: ChatBotMessageType.AI, content: "March 1.", metadata: { Sources: [{ title: "NOFO", uri: "s3://b/k" }], Citations: [] } },
    ]);
  });

  it("reads a sources list stored on its own as the Sources", () => {
    const [, answer] = parseChatHistory([{ user: "Q", chatbot: "A", metadata: '[{"title":"NOFO","uri":"s3://b/k"}]' }]);
    expect(answer.metadata).toEqual({ Sources: [{ title: "NOFO", uri: "s3://b/k" }] });
  });

  it("keeps the answer when its metadata does not parse", () => {
    const [, answer] = parseChatHistory([{ user: "Q", chatbot: "A", metadata: "{ not json" }]);
    expect(answer).toEqual({ type: ChatBotMessageType.AI, content: "A", metadata: {} });
  });

  it("skips entries that are not stored turns", () => {
    const stray = { type: "ai", content: "old" } as unknown as ChatHistoryEntry;
    expect(parseChatHistory([stray])).toEqual([]);
  });
});
