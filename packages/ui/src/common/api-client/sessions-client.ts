import { Utils } from "../utils";
import { AppConfig } from "../types/app";
import type { ChatHistoryEntry } from "../types/document";
import { apiFetch } from "../session-ended";
import { bodyMessage, readBody, requestJson, type JsonRequest } from "./request";

/** The session handler answers a failure with a JSON string, or an object with `message` or `error`. */
const SERVER_MESSAGE = ["message", "error"] as const;

export interface ChatSession {
  sessionId: string;
  userId: string;
  title: string;
  documentIdentifier: string;
  chatHistory: ChatHistoryEntry[];
  lastModified?: string;
}

/** One page of a chat: its newest messages, or the ones before `cursor`. */
export interface ChatSessionPage extends ChatSession {
  /** Pass back as `cursor` to fetch the next older page; null once the oldest message is loaded. */
  olderCursor: string | null;
}

/** Raw session record as returned by the list sessions API (snake_case). */
export interface SessionListItem {
  session_id: string;
  title: string;
  time_stamp: string;
  document_identifier?: string;
}

type KeysReply = { document_keys?: unknown; exists?: unknown };

export class SessionsClient {
  private readonly API: string;

  constructor(config: AppConfig) {
    this.API = config.httpEndpoint;
  }

  private post<T = unknown>(body: Record<string, unknown>, request: Partial<JsonRequest> = {}): Promise<T> {
    return requestJson<T>(this.API + '/user-session', {
      method: 'POST',
      body,
      bearer: true,
      expectStatus: 200,
      fallback: (status) => `Chat request failed (HTTP ${status})`,
      ...request,
    });
  }

  async createSession(session: ChatSession) {
    return this.post(
      {
        operation: 'add_session',
        session_id: session.sessionId,
        user_id: session.userId,
        title: session.title,
        document_identifier: session.documentIdentifier,
        chat_history: session.chatHistory || [],
      },
      { messageFrom: SERVER_MESSAGE }
    );
  }

  /** A chat's newest messages, or the page before `cursor`. */
  async getSession(params: { sessionId: string; userId: string; cursor?: string }): Promise<ChatSessionPage | null> {
    const auth = await Utils.authenticate();
    let validData = false;
    let output;
    let runs = 0;
    const limit = 3;
    let errorMessage = "Could not load chat";

    while (!validData && runs < limit) {
      runs += 1;
      const response = await apiFetch(this.API + '/user-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + auth,
        },
        body: JSON.stringify({
          operation: 'get_session',
          session_id: params.sessionId,
          user_id: params.userId,
          cursor: params.cursor,
        }),
      });

      if (response.status != 200) {
        errorMessage = bodyMessage(await readBody(response), SERVER_MESSAGE) ?? errorMessage;
        break;
      }

      try {
        output = await response.json();
        validData = true;
      } catch {
        // An unreadable body is asked for again.
      }
    }

    if (!validData) {
      throw new Error(errorMessage);
    }

    if (!output) {
      return null;
    }

    return {
      sessionId: params.sessionId,
      userId: params.userId,
      title: output.title || '',
      documentIdentifier: output.document_identifier || '',
      chatHistory: output.chat_history || [],
      lastModified: output.last_modified || new Date().toISOString(),
      olderCursor: output.older_cursor ?? null,
    };
  }

  async appendChatEntry(params: {
    sessionId: string;
    userId: string;
    documentIdentifier: string;
    entry: ChatHistoryEntry;
  }) {
    return this.post(
      {
        operation: 'update_session',
        session_id: params.sessionId,
        user_id: params.userId,
        document_identifier: params.documentIdentifier,
        new_chat_entry: [params.entry],
      },
      { messageFrom: SERVER_MESSAGE }
    );
  }

  /**
   * The chat's selected library documents. `documentKeys` null with `exists` true is a chat from
   * before the library (it reads its grant's old folder); `exists` false is a chat not saved yet.
   */
  async getDocumentKeys(sessionId: string): Promise<{ documentKeys: string[] | null; exists: boolean }> {
    const data = await this.post<KeysReply>({ operation: 'get_document_keys', session_id: sessionId });
    return { documentKeys: Array.isArray(data.document_keys) ? data.document_keys : null, exists: Boolean(data.exists) };
  }

  /** Works before the chat's first save; the save keeps it. Returns what the server kept. */
  async setDocumentKeys(sessionId: string, documentKeys: string[]): Promise<string[]> {
    const data = await this.post<KeysReply>({ operation: 'set_document_keys', session_id: sessionId, document_keys: documentKeys });
    return Array.isArray(data.document_keys) ? data.document_keys : documentKeys;
  }

  async deleteSession(sessionId: string, userId: string): Promise<void> {
    await this.post(
      { operation: 'delete_session', session_id: sessionId, user_id: userId },
      { messageFrom: SERVER_MESSAGE, fallback: (status) => `Could not delete the chat (HTTP ${status})`, discardBody: true }
    );
  }

  async getSessions(userId: string, documentIdentifier?: string | null, all: boolean = false): Promise<SessionListItem[]> {
    return this.post(
      {
        operation: all ? 'list_all_sessions_by_user_id' : 'list_sessions_by_user_id',
        user_id: userId,
        document_identifier: documentIdentifier || undefined,
      },
      { fallback: 'Failed to fetch sessions' }
    );
  }
}
