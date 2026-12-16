import { Utils } from "../utils";
import { apiFetch } from "../session-ended";
import { ACCESS_DENIED_EVENT } from "../access-denied";

type ErrorField = "message" | "error";

/** A refused request; `status` is the HTTP status. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** A 403 ACCESS_DENIED_STATE: the grant belongs to another state; `body` is what the access-denied dialog shows. */
export class AccessDeniedError extends ApiError {
  readonly body: unknown;

  constructor(message: string, body: unknown) {
    super(message, 403);
    this.name = "AccessDeniedError";
    this.body = body;
  }
}

/** Raises the access-denied dialog and returns its error for a 403 ACCESS_DENIED_STATE, else null. */
export function accessDeniedError(status: number, body: unknown): AccessDeniedError | null {
  if (status !== 403 || (body as { error?: unknown } | null)?.error !== "ACCESS_DENIED_STATE") return null;
  window.dispatchEvent(new CustomEvent(ACCESS_DENIED_EVENT, { detail: body }));
  return new AccessDeniedError(bodyMessage(body, ["message"]) ?? "This grant is not available to you.", body);
}

/** The parsed JSON body, or null when there is none (a gateway may answer with HTML). */
export async function readBody(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text());
  } catch {
    return null;
  }
}

/** The server's own words in an error body: a JSON string, or the first of `fields` that holds text. */
export function bodyMessage(body: unknown, fields: readonly ErrorField[] = ["message", "error"]): string | null {
  if (fields.length === 0) return null;
  if (typeof body === "string") return body || null;
  if (typeof body !== "object" || body === null) return null;
  for (const field of fields) {
    const value = (body as Record<string, unknown>)[field];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

export interface JsonRequest {
  method?: string;
  /** Sent as JSON. */
  body?: unknown;
  /** Sends "Bearer <token>"; the API accepts the bare token too. */
  bearer?: boolean;
  /** Omits the JSON Content-Type header. */
  noContentType?: boolean;
  /** The one status that counts as success; any 2xx when unset. */
  expectStatus?: number;
  /** Body fields read for the error text, in order, plus a JSON string body; unset, the body is not read. */
  messageFrom?: readonly ErrorField[];
  /** The error text when the body has none. */
  fallback?: string | ((status: number) => string);
  /** A specific error for a refusal the caller knows by its body, checked first. */
  refusal?: (status: number, body: unknown) => Error | null;
  /** Resolves without reading a success body. */
  discardBody?: boolean;
  signal?: AbortSignal;
}

/**
 * An authenticated API call that returns the parsed JSON body, or throws the server's message.
 * Every 403 ACCESS_DENIED_STATE raises the access-denied dialog and throws AccessDeniedError.
 */
export async function requestJson<T>(url: string | URL, request: JsonRequest = {}): Promise<T> {
  const token = await Utils.authenticate();
  const headers: Record<string, string> = request.noContentType ? {} : { "Content-Type": "application/json" };
  headers.Authorization = request.bearer ? `Bearer ${token}` : token;
  const response = await apiFetch(url, {
    method: request.method ?? "GET",
    headers,
    ...(request.body !== undefined && { body: JSON.stringify(request.body) }),
    ...(request.signal && { signal: request.signal }),
  });
  const ok = request.expectStatus === undefined ? response.ok : response.status === request.expectStatus;
  if (!ok) {
    const body = await readBody(response);
    const refused = accessDeniedError(response.status, body) ?? request.refusal?.(response.status, body);
    if (refused) throw refused;
    const fallback = request.fallback ?? ((status: number) => `Error: ${status}`);
    throw new ApiError(
      bodyMessage(body, request.messageFrom ?? []) ?? (typeof fallback === "function" ? fallback(response.status) : fallback),
      response.status
    );
  }
  return request.discardBody ? (undefined as T) : response.json();
}

/** The body's message when it reports `code` with `status`: "" when it carries none, null for any other response. */
export function refusalMessage(status: number, body: unknown, expected: number, code: string): string | null {
  if (status !== expected || typeof body !== "object" || body === null) return null;
  const { error, message } = body as { error?: unknown; message?: unknown };
  if (error !== code) return null;
  return typeof message === "string" ? message : "";
}
