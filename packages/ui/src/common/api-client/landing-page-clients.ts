import type { ProcessingReviewList, ReviewDetail, ProcessingMetrics } from "../types/processing-review";
import { AppConfig } from "../types/app";
import type { CustomQuestion, GrantTypeId } from "../types/nofo";
import { apiFetch } from "../session-ended";
import { ACCESS_DENIED_EVENT } from "../access-denied";
import { grantInReviewError } from "./grant-in-review";
import { ApiError, requestJson, type JsonRequest } from "./request";

/** Admin calls answer a refusal with `{ message }` or `{ error }`. */
const ADMIN_MESSAGE = ["message", "error"] as const;

export interface GrantChanges {
  status?: "active" | "archived";
  isPinned?: boolean;
  expirationDate?: string | null;
  grantType?: GrantTypeId | null;
  category?: string;
  agency?: string;
  isRolling?: boolean;
}

export interface StateOverlay {
  nofoName: string;
  state: string;
  note: string;
  customQuestions: CustomQuestion[];
  updatedAt: string | null;
}

/** An ACCESS_DENIED_STATE refusal raises the access-denied dialog; the error keeps the body. */
function accessDeniedSummaryError(status: number, body: unknown): Error | null {
  if (status === 403 && (body as { error?: unknown } | null)?.error === "ACCESS_DENIED_STATE") {
    window.dispatchEvent(new CustomEvent(ACCESS_DENIED_EVENT, { detail: body }));
    return Object.assign(new Error("ACCESS_DENIED_STATE"), { status: 403, body });
  }
  return grantInReviewError(status, body);
}

export class LandingPageClient {
  private readonly API: string;

  constructor(appConfig: AppConfig) {
    this.API = appConfig.httpEndpoint;
  }

  // Grant rows and summaries are untyped here; callers read the fields they need.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private request<T = any>(path: string | URL, request: JsonRequest = {}): Promise<T> {
    return requestJson<T>(typeof path === "string" ? `${this.API}${path}` : path, request);
  }

  async getNOFOs() {
    return this.request("/s3-nofo-bucket-data");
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
    return this.request(url, { refusal: accessDeniedSummaryError });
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

  async getUploadURL(
    fileName: string,
    fileType: string,
    scope: "federal" | "state",
    state?: string
  ): Promise<string> {
    if (!fileType) {
      throw new Error("Must have a valid file type (PDF, TXT, or DOCX).");
    }
    const data = await this.request<{ signedUrl: string }>("/test-url", {
      method: "POST",
      body: { fileName, fileType, scope, ...(scope === "state" && state ? { state } : {}) },
      messageFrom: ["message"],
      fallback: "Failed to get upload URL",
    });
    return data.signedUrl;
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

  async getProcessingReviews(status?: string): Promise<ProcessingReviewList> {
    const url = new URL(`${this.API}/admin/processing-reviews`);
    if (status) url.searchParams.append("status", status);
    const data = await this.request<{ reviews?: ProcessingReviewList["reviews"]; expiredOpenCount?: number }>(url, {
      messageFrom: ADMIN_MESSAGE,
    });
    return { reviews: data.reviews || [], expiredOpenCount: data.expiredOpenCount ?? 0 };
  }

  async closeExpiredReviews(): Promise<{ closed: number }> {
    return this.request("/admin/processing-reviews/close-expired", { method: "POST", messageFrom: ADMIN_MESSAGE });
  }

  async getReviewDetail(nofoName: string): Promise<ReviewDetail> {
    const data = await this.request<{ review: ReviewDetail }>(
      `/admin/processing-reviews/${encodeURIComponent(nofoName)}`,
      { messageFrom: ADMIN_MESSAGE }
    );
    return data.review;
  }

  async approveReview(
    nofoName: string,
    corrections?: Record<string, unknown>,
    notes?: string,
    reviewId?: string
  ): Promise<void> {
    await this.request(`/admin/processing-reviews/${encodeURIComponent(nofoName)}/approve`, {
      method: "POST",
      body: { corrections, notes, reviewId },
      messageFrom: ["error", "message"],
      discardBody: true,
    });
  }

  async rejectReview(nofoName: string, reason: string, reviewId?: string): Promise<void> {
    await this.request(`/admin/processing-reviews/${encodeURIComponent(nofoName)}/reject`, {
      method: "POST",
      body: { reason, reviewId },
      messageFrom: ADMIN_MESSAGE,
      discardBody: true,
    });
  }

  async markNeedsReupload(nofoName: string, notes: string, reviewId?: string): Promise<void> {
    await this.request(`/admin/processing-reviews/${encodeURIComponent(nofoName)}/needs-reupload`, {
      method: "POST",
      body: { notes, reviewId },
      messageFrom: ADMIN_MESSAGE,
      discardBody: true,
    });
  }

  async getReuploadUrl(nofoName: string, fileType: string): Promise<{ signedUrl: string; objectKey: string }> {
    return this.request("/admin/reupload-nofo", {
      method: "POST",
      body: { nofoName, fileType },
      messageFrom: ADMIN_MESSAGE,
    });
  }

  async reprocessNofo(nofoName: string): Promise<void> {
    await this.request("/admin/reprocess-nofo", {
      method: "POST",
      body: { nofoName },
      messageFrom: ADMIN_MESSAGE,
      discardBody: true,
    });
  }

  async getProcessingMetrics(): Promise<ProcessingMetrics> {
    const data = await this.request<{ metrics: ProcessingMetrics }>("/admin/processing-metrics", {
      messageFrom: ADMIN_MESSAGE,
    });
    return data.metrics;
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
