import type { ProcessingReviewList, ReviewDetail, ProcessingMetrics } from "../types/processing-review";
import { AppConfig } from "../types/app";
import { requestJson, type JsonRequest } from "./request";

/** Admin calls answer a refusal with `{ message }` or `{ error }`. */
const ADMIN_MESSAGE = ["message", "error"] as const;

/** The admin queue of grants held after processing, and its metrics. */
export class ProcessingReviewsClient {
  private readonly API: string;

  constructor(appConfig: AppConfig) {
    this.API = appConfig.httpEndpoint;
  }

  private request<T>(path: string | URL, request: JsonRequest = {}): Promise<T> {
    return requestJson<T>(typeof path === "string" ? `${this.API}${path}` : path, request);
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
}
