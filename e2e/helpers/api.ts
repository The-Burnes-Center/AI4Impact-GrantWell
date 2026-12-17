/**
 * The app's own HTTP API, called as the test user. The handlers take the user from the JWT's
 * `sub`, not from the body, so nothing here can reach another user's rows.
 */
import type { Response } from "@playwright/test";
import { appConfig, sleep } from "./config";
import { tokens } from "./session";

/** A response from the app's API with this method, whose path ends with `path`. */
export const isApiCall = (r: Response, method: string, path: string) =>
  r.request().method() === method && new URL(r.url()).pathname.endsWith(path);

export interface Grant {
  name: string;
  status: string;
  processing_status: string | null;
  expiration_date: string | null;
  scope: string | null;
}

export interface NofoSummary {
  EligibilityCriteria?: { item: string; description: string }[];
  RequiredDocuments?: { item: string; description: string }[];
  ProjectNarrativeSections?: { item: string; description: string }[];
  KeyDeadlines?: { item: string; description: string }[];
}

export interface DraftJob {
  status: string;
  sectionNames?: string[];
  failedSections?: string[];
}

export interface LibraryDocument {
  key: string;
  name: string;
  folder: string;
  size: number;
  lastModified: string;
}

export const JOB_DONE = ["completed", "partial", "error"];

export interface RawResponse {
  status: number;
  text: string;
}

/** One API call that returns the status instead of throwing. `token: "none"` sends no Authorization header. */
export async function rawCall(
  method: string,
  path: string,
  { body, token = "user" }: { body?: object; token?: "none" | "user" } = {}
): Promise<RawResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token === "user") headers.Authorization = `Bearer ${(await tokens()).idToken}`;
  const response = await fetch(`${appConfig().httpEndpoint.replace(/\/$/, "")}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, text: await response.text() };
}

async function call<T>(method: string, path: string, body?: object): Promise<T> {
  const { status, text } = await rawCall(method, path, { body });
  if (status < 200 || status > 299) throw new Error(`${method} ${path} → ${status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function listGrants(): Promise<Grant[]> {
  return (await call<{ nofoData: Grant[] }>("GET", "/s3-nofo-bucket-data")).nofoData;
}

/** The grant's S3 folder key, URL-encoded for a query string. */
export const grantKey = (grantName: string) => encodeURIComponent(`${grantName}/`);

export async function nofoSummary(grantName: string): Promise<NofoSummary> {
  return (await call<{ data: NofoSummary }>("GET", `/s3-nofo-summary?documentKey=${grantKey(grantName)}`)).data;
}

export async function draftJob(jobId: string): Promise<DraftJob> {
  return call<DraftJob>("GET", `/draft-generation-jobs/${encodeURIComponent(jobId)}`);
}

export async function listSessionIds(): Promise<string[]> {
  const { sub } = await tokens();
  const items = await call<{ session_id: string }[]>("POST", "/user-session", {
    operation: "list_all_sessions_by_user_id",
    user_id: sub,
  });
  return items.map((i) => i.session_id);
}

export async function deleteSession(sessionId: string): Promise<void> {
  const { sub } = await tokens();
  await call("POST", "/user-session", { operation: "delete_session", session_id: sessionId, user_id: sub });
}

export async function listDraftIds(): Promise<string[]> {
  const { sub } = await tokens();
  const items = await call<{ sessionId: string }[]>("POST", "/user-draft", {
    operation: "list_all_drafts_by_user_id",
    user_id: sub,
  });
  return items.map((i) => i.sessionId);
}

export async function deleteDraft(sessionId: string): Promise<void> {
  const { sub } = await tokens();
  await call("POST", "/user-draft", { operation: "delete_draft", session_id: sessionId, user_id: sub });
}

/** The library keys a chat reads; `exists` is false until the chat has a saved header. */
export async function chatDocumentKeys(sessionId: string): Promise<{ document_keys: string[] | null; exists: boolean }> {
  const { sub } = await tokens();
  return call("POST", "/user-session", { operation: "get_document_keys", session_id: sessionId, user_id: sub });
}

export async function setChatDocumentKeys(sessionId: string, keys: string[]): Promise<string[]> {
  const { sub } = await tokens();
  const result = await call<{ document_keys: string[] }>("POST", "/user-session", {
    operation: "set_document_keys",
    session_id: sessionId,
    user_id: sub,
    document_keys: keys,
  });
  return result.document_keys;
}

export interface ChatTurn {
  user: string;
  chatbot: string;
  /** JSON: { Sources: { title, uri }[], Citations?: { n, document, quote }[] } */
  metadata: string;
}

/** The chat's newest turns, oldest first, as the session store keeps them. */
export async function chatTurns(sessionId: string): Promise<ChatTurn[]> {
  const { sub } = await tokens();
  const session = await call<{ chat_history?: ChatTurn[] }>("POST", "/user-session", {
    operation: "get_session",
    session_id: sessionId,
    user_id: sub,
  });
  return session.chat_history ?? [];
}

export async function listDocuments(): Promise<LibraryDocument[]> {
  return (await call<{ documents: LibraryDocument[] }>("POST", "/user-documents/list", {})).documents;
}

export async function deleteDocument(key: string): Promise<void> {
  await call("POST", "/user-documents/delete", { KEY: key });
}

/** The stored bytes of a library document, through the app's presigned download URL. */
export async function downloadDocument(key: string): Promise<string> {
  const { signedUrl } = await call<{ signedUrl: string }>("POST", "/user-documents/download-url", { fileName: key });
  const response = await fetch(signedUrl);
  if (!response.ok) throw new Error(`Download of ${key} → ${response.status}`);
  return response.text();
}

export async function clearRecentlyViewed(): Promise<void> {
  await call("PUT", "/user-profile/recently-viewed", { items: [], mode: "replace" });
}

/** Polls a draft-generation job until it has finished, or until `timeoutMs`. */
export async function waitForJob(jobId: string, timeoutMs: number): Promise<DraftJob> {
  const deadline = Date.now() + timeoutMs;
  let job = await draftJob(jobId);
  while (!JOB_DONE.includes(job.status) && Date.now() < deadline) {
    await sleep(5_000);
    job = await draftJob(jobId);
  }
  return job;
}

/**
 * Deletes a draft once nothing can re-create it: the pipeline's Assemble step upserts the draft
 * when the job ends, and the version writer can add a row after the first purge, so it waits for
 * the job and deletes twice.
 */
export async function deleteDraftSafely(sessionId: string, jobId?: string): Promise<void> {
  if (jobId) await waitForJob(jobId, 15 * 60_000);
  await deleteDraft(sessionId);
  await sleep(10_000);
  await deleteDraft(sessionId);
}
