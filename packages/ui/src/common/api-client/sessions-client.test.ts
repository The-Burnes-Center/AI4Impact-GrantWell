import { describe, expect, it } from "vitest";
import { json, stubFetch } from "../../test/fetch-routes";
import { testConfig } from "../../test/render";
import { SessionsClient } from "./sessions-client";

const SESSION = "POST /user-session";
const client = () => new SessionsClient(testConfig);

describe("SessionsClient.deleteSession", () => {
  it("rejects when the server refuses the delete", async () => {
    stubFetch({ [SESSION]: json("An unexpected error occurred", 500) });
    await expect(client().deleteSession("s1")).rejects.toThrow("An unexpected error occurred");
  });

  it("rejects with the status when the body says nothing", async () => {
    stubFetch({ [SESSION]: new Response("<html>Bad gateway</html>", { status: 502 }) });
    await expect(client().deleteSession("s1")).rejects.toThrow("Could not delete the chat (HTTP 502)");
  });

  it("resolves once the chat is deleted", async () => {
    const net = stubFetch({ [SESSION]: json({ message: "deleted" }) });
    await expect(client().deleteSession("s1")).resolves.toBeUndefined();
    expect(net.last(SESSION).body).toEqual({ operation: "delete_session", session_id: "s1" });
  });
});

describe("SessionsClient.getSession", () => {
  it("throws the server's message from an object body", async () => {
    stubFetch({ [SESSION]: json({ error: "Unauthorized: missing JWT claims" }, 401) });
    await expect(client().getSession({ sessionId: "s1" })).rejects.toThrow("Unauthorized: missing JWT claims");
  });

  it("keeps a missing chat's message, which the chat page matches", async () => {
    stubFetch({ [SESSION]: json("No record found with session id: s1", 404) });
    await expect(client().getSession({ sessionId: "s1" })).rejects.toThrow("No record found with session id: s1");
  });
});

describe("SessionsClient saves that fail", () => {
  const entry = { user: "Hi", chatbot: "Hello", metadata: "{}" };
  const SAVES: [string, () => Promise<unknown>][] = [
    ["createSession", () => client().createSession({ sessionId: "s1", title: "Chat", documentIdentifier: "Bridge Grant/", chatHistory: [] })],
    ["appendChatEntry", () => client().appendChatEntry({ sessionId: "s1", documentIdentifier: "Bridge Grant/", entry })],
  ];

  it.each(SAVES)("%s shows the server's message from an object body", async (_name, call) => {
    stubFetch({ [SESSION]: json({ message: "Session limit reached" }, 400) });
    await expect(call()).rejects.toThrow("Session limit reached");
  });
});

describe("SessionsClient errors from the session handler", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["getSessions", () => client().getSessions()],
    ["getDocumentKeys", () => client().getDocumentKeys("s1")],
    ["setDocumentKeys", () => client().setDocumentKeys("s1", [])],
    ["getSession", () => client().getSession({ sessionId: "s1" })],
  ])("%s shows the handler's { error } message", async (_name, call) => {
    stubFetch({ [SESSION]: json({ error: "session_id must not contain '#'" }, 400) });
    await expect(call()).rejects.toThrow("session_id must not contain '#'");
  });

  it("sends no user_id; the server reads the caller from the token", async () => {
    const net = stubFetch({ [SESSION]: json([]) });
    await client().getSessions("Bridge Grant/", true);
    expect(net.last(SESSION).body).toEqual({ operation: "list_all_sessions_by_user_id", document_identifier: "Bridge Grant/" });
  });
});
