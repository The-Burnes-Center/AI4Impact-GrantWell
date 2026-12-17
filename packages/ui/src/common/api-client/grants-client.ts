import { AppConfig } from "../types/app";
import type { RawNOFOData } from "../types/document";
import { toNofo, type CustomQuestion, type GrantTypeId, type NOFO } from "../types/nofo";
import { apiFetch } from "../session-ended";
import { grantInReviewError } from "./grant-in-review";
import { ApiError, requestJson, type JsonRequest } from "./request";

export interface GrantChanges {
  status?: "active" | "archived";
  isPinned?: boolean;
  expirationDate?: string | null;
  grantType?: GrantTypeId | null;
  category?: string;
  agency?: string;
  isRolling?: boolean;
}

export type UploadDetails = Pick<GrantChanges, "grantType" | "category" | "agency" | "isRolling">;

export interface StateOverlay {
  nofoName: string;
  state: string;
  note: string;
  customQuestions: CustomQuestion[];
  updatedAt: string | null;
}

export interface GrantList {
  nofoData: RawNOFOData[];
}

/** A grant's type, deadline and rolling flag, as the grant pages show them. */
export interface GrantFacts {
  grantType?: string | null;
  expirationDate?: string | null;
  isRolling?: boolean;
}

/**
 * The facts a summary response carries beside `data`; null from an API that does not send them
 * yet, so the caller falls back to the grant list.
 */
export function summaryGrantFacts(response: unknown): GrantFacts | null {
  if (typeof response !== "object" || response === null || !("grant_type" in response)) return null;
  const source = response as Record<string, unknown>;
  return {
    grantType: (source.grant_type as string | null | undefined) ?? null,
    expirationDate: (source.expiration_date as string | null | undefined) ?? null,
    isRolling: source.is_rolling === true,
  };
}

/** The facts of `name` in a grant list; null when it is not listed. */
export function listedGrantFacts(grants: readonly NOFO[], name: string): GrantFacts | null {
  const grant = grants.find((g) => g.name === name);
  return grant ? { grantType: grant.grantType, expirationDate: grant.expirationDate, isRolling: grant.isRolling } : null;
}

export interface GrantSearchResult {
  name: string;
  score: number;
  source: "hybrid" | "category" | "agency";
  reason: string;
}

export interface GrantSearchResponse {
  results: GrantSearchResult[];
  query: string;
  searchTimeMs: number;
}

export class GrantsClient {
  private readonly API: string;

  constructor(appConfig: AppConfig) {
    this.API = appConfig.httpEndpoint;
  }

  // Grant rows and summaries are untyped here; callers read the fields they need.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private request<T = any>(path: string | URL, request: JsonRequest = {}): Promise<T> {
    return requestJson<T>(typeof path === "string" ? `${this.API}${path}` : path, request);
  }

  async getNOFOs(): Promise<GrantList> {
    const data = await this.request<Partial<GrantList>>("/s3-nofo-bucket-data");
    return { nofoData: Array.isArray(data?.nofoData) ? data.nofoData : [] };
  }

  /** Every grant the caller can see, including those still being processed. */
  async getGrants(): Promise<NOFO[]> {
    return (await this.getNOFOs()).nofoData.map(toNofo);
  }

  /** `committed` marks a deliberate search (Enter or a picked result); only those are logged. */
  async searchGrants(query: string, committed: boolean, signal?: AbortSignal): Promise<GrantSearchResponse> {
    return this.request("/ai-grant-search", {
      method: "POST",
      bearer: true,
      body: { query, committed },
      signal,
      fallback: (status) => `Search failed (${status})`,
    });
  }

  /**
   * `citations` adds each requirement's quoted sources; only the Requirements page shows them.
   * `forApplication` is for Write application, which still gets the grant's name and narrative
   * sections while the grant is in review (the response then has `inReview: true`).
   */
  async getNOFOSummary(
    documentKey: string,
    { citations = false, forApplication = false }: { citations?: boolean; forApplication?: boolean } = {}
  ) {
    const url = new URL(`${this.API}/s3-nofo-summary`);
    url.searchParams.append("documentKey", documentKey);
    if (citations) url.searchParams.append("citations", "1");
    if (forApplication) url.searchParams.append("for", "application");
    return this.request(url, { refusal: grantInReviewError });
  }

  /** A short-lived link to the grant's PDF; `available: false` when its source is text, null when there is none to open. */
  async getGrantPdf(grant: string): Promise<{ available: boolean; signedUrl?: string } | null> {
    const url = new URL(`${this.API}/grant-pdf-url`);
    url.searchParams.append("grant", grant);
    try {
      return await this.request(url, { noContentType: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Only Write application reads these; while the grant is in review it gets the question text alone. */
  async getNOFOQuestions(documentKey: string) {
    const url = new URL(`${this.API}/s3-nofo-questions`);
    url.searchParams.append("documentKey", documentKey);
    url.searchParams.append("for", "application");
    return this.request(url);
  }

  /** `grantDetailsSaved` is false from an API that ignored `details`. */
  async getUploadURL(
    fileName: string,
    fileType: string,
    scope: "federal" | "state",
    state?: string,
    details: UploadDetails = {}
  ): Promise<{ signedUrl: string; grantDetailsSaved: boolean }> {
    if (!fileType) {
      throw new Error("Must have a valid file type (PDF, TXT, or DOCX).");
    }
    const data = await this.request<{ signedUrl: string; grantDetailsSaved?: boolean }>("/admin/grant-upload-url", {
      method: "POST",
      body: { fileName, fileType, scope, ...(scope === "state" && state ? { state } : {}), ...details },
      messageFrom: ["message"],
      fallback: "Failed to get upload URL",
    });
    return { signedUrl: data.signedUrl, grantDetailsSaved: data.grantDetailsSaved === true };
  }

  /** PUTs the file to the presigned URL the API gave. */
  async uploadFileToS3(url: string, file: File) {
    const response = await apiFetch(url, {
      method: "PUT",
      body: file,
      headers: {
        "Content-Type": file.type,
      },
    });
    if (!response.ok) {
      throw new Error(`Error: ${response.status}`);
    }
    return true;
  }

  async renameNOFO(oldName: string, newName: string) {
    return this.request("/s3-nofo-rename", { method: "POST", body: { oldName, newName }, messageFrom: ["message"] });
  }

  async deleteNOFO(nofoName: string) {
    return this.request("/s3-nofo-delete", { method: "DELETE", body: { nofoName }, messageFrom: ["message"] });
  }

  /** Absent fields are left as they are; a null expirationDate clears it. */
  async updateNOFOStatus(nofoName: string, changes: GrantChanges) {
    return this.request("/s3-nofo-status", {
      method: "POST",
      body: { nofoName, ...changes },
      messageFrom: ["error", "message"],
    });
  }

  async updateNOFOSummary(nofoName: string, summary: Record<string, unknown>) {
    return this.request("/s3-nofo-summary-update", { method: "POST", body: { nofoName, summary }, messageFrom: ["message"] });
  }

  async submitFeedback(foundWhatLookingFor: "Yes" | "No", feedbackText: string) {
    return this.request("/submit-feedback", {
      method: "POST",
      body: { found_what_looking_for: foundWhatLookingFor, feedback_text: feedbackText },
      messageFrom: ["message"],
    });
  }

  async triggerAutomatedScraper() {
    return this.request("/automated-nofo-scraper", { method: "POST", messageFrom: ["message", "error"] });
  }

  /** The grant's overlay row: the guidance note and the admin-authored custom questions. */
  async getStateOverlay(nofoName: string): Promise<StateOverlay> {
    const data = await this.request<Partial<StateOverlay>>(`/nofo-overlay?nofoName=${encodeURIComponent(nofoName)}`, {
      messageFrom: ["message"],
    });
    return { customQuestions: [], ...data } as StateOverlay;
  }

  /** An empty note clears it. */
  async putStateOverlay(nofoName: string, note: string) {
    return this.request("/nofo-overlay", { method: "PUT", body: { nofoName, note }, messageFrom: ["message"] });
  }

  /**
   * Independent of the guidance note: the backend writes only this field, so the two editors never
   * clobber each other. An empty array clears them. Ids are server-controlled; new questions may omit `id`.
   */
  async putCustomQuestions(nofoName: string, customQuestions: CustomQuestion[]) {
    return this.request("/nofo-overlay", { method: "PUT", body: { nofoName, customQuestions }, messageFrom: ["message"] });
  }

  /** Forks a federal grant into a copy the caller's state fully controls. */
  async promoteToCopy(nofoName: string): Promise<{ newName: string; state: string }> {
    return this.request("/nofo-promote-copy", { method: "POST", body: { nofoName }, messageFrom: ["message"] });
  }
}
