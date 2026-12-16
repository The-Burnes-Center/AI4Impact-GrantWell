import { ChatBotHistoryItem, ChatBotMessageType } from "./types";

type ChatMetadata = ChatBotHistoryItem["metadata"];

export const ERROR_SENTINEL = "<!ERROR!>:";
export const RESET_SENTINEL = "<!RESET!>";
export const LIMIT_SENTINEL = "<!LIMIT!>";
export const NEXT_SENTINEL = "<!NEXT!>";
export const ACCESS_DENIED_SENTINEL = "<!ACCESS_DENIED!>";
export const EOF_SENTINEL = "!<|EOF_STREAM|>!";

export const CHAT_ERROR_MESSAGE = "Something went wrong while answering. Try again in a moment.";

/**
 * The user-facing text of an error frame from the chat socket: whatever follows
 * the error sentinel, or a plain default when nothing does.
 */
export function chatErrorText(frame: string): string {
  const at = frame.indexOf(ERROR_SENTINEL);
  const text = at === -1 ? "" : frame.slice(at + ERROR_SENTINEL.length).trim();
  return text || CHAT_ERROR_MESSAGE;
}

/**
 * API Gateway's own frames on the chat socket, such as `{"message": "Endpoint request timed out",
 * "connectionId": "…", "requestId": "…"}`. They are never part of the answer.
 */
export function isGatewayErrorFrame(frame: unknown): boolean {
  if (typeof frame !== "string" || !frame.trimStart().startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(frame);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    return typeof record.message === "string" && ("connectionId" in record || "requestId" in record);
  } catch {
    return false;
  }
}

/** Turns stored `{ user, chatbot, metadata }` turns into a Human message (skipped when empty, as for the greeting) and an AI message. */
export function parseChatHistory(backendHistory: Array<Record<string, unknown>>): ChatBotHistoryItem[] {
  if (!backendHistory || !Array.isArray(backendHistory)) {
    return [];
  }

  const frontendHistory: ChatBotHistoryItem[] = [];

  for (const entry of backendHistory) {
    if (entry.user !== undefined && entry.chatbot !== undefined) {
      const isEmptyUser = entry.user === "";
      
      let metadata: ChatMetadata = {};
      try {
        if (typeof entry.metadata === 'string' && entry.metadata.trim()) {
          const parsed = JSON.parse(entry.metadata);
          if (Array.isArray(parsed)) {
            metadata = { Sources: parsed } as ChatMetadata;
          } else {
            metadata = parsed as ChatMetadata;
          }
        } else if (entry.metadata) {
          if (Array.isArray(entry.metadata)) {
            metadata = { Sources: entry.metadata } as ChatMetadata;
          } else {
            metadata = entry.metadata as ChatMetadata;
          }
        }
      } catch (e) {
        console.warn('Failed to parse metadata:', e);
        metadata = {};
      }

      if (!isEmptyUser) {
        frontendHistory.push({
          type: ChatBotMessageType.Human,
          content: String(entry.user),
          metadata: {},
        });
      }

      frontendHistory.push({
        type: ChatBotMessageType.AI,
        content: String(entry.chatbot),
        metadata: metadata,
      });
    } else if (entry.type && entry.content) {
      let metadata: ChatMetadata = (entry.metadata || {}) as ChatMetadata;
      
      if (metadata && typeof metadata === 'object' && !('Sources' in metadata) && Array.isArray(metadata)) {
        metadata = { Sources: metadata } as ChatMetadata;
      }
      
      frontendHistory.push({
        type: entry.type as ChatBotMessageType,
        content: String(entry.content),
        metadata: metadata,
      });
    }
  }

  return frontendHistory;
}
