import { describe, expect, it } from "vitest";
import { json, stubFetch } from "../../test/fetch-routes";
import { testConfig } from "../../test/render";
import { LandingPageClient } from "./landing-page-clients";
import { AnalyticsClient } from "./analytics-client";

const client = () => new LandingPageClient(testConfig);

const ADMIN_CALLS: [string, () => Promise<unknown>][] = [
  ["GET /admin/processing-reviews", () => client().getProcessingReviews("pending")],
  ["GET /admin/processing-reviews/Bridge%20Grant", () => client().getReviewDetail("Bridge Grant")],
  ["POST /admin/processing-reviews/close-expired", () => client().closeExpiredReviews()],
  ["POST /admin/processing-reviews/Bridge%20Grant/reject", () => client().rejectReview("Bridge Grant", "Wrong file")],
  ["POST /admin/processing-reviews/Bridge%20Grant/needs-reupload", () => client().markNeedsReupload("Bridge Grant", "Scanned")],
  ["POST /admin/reupload-nofo", () => client().getReuploadUrl("Bridge Grant", "application/pdf")],
  ["POST /admin/reprocess-nofo", () => client().reprocessNofo("Bridge Grant")],
  ["GET /admin/processing-metrics", () => client().getProcessingMetrics()],
  ["GET /admin/analytics", () => new AnalyticsClient(testConfig).getAnalytics(30)],
];

describe("admin calls that fail", () => {
  it.each(ADMIN_CALLS)("%s shows the server's message", async (route, call) => {
    stubFetch({ [route]: json({ message: "Only admins can do that" }, 403) });
    await expect(call()).rejects.toThrow("Only admins can do that");
  });

  it.each(ADMIN_CALLS)("%s falls back to the error, then the status", async (route, call) => {
    stubFetch({ [route]: json({ error: "Review not found" }, 404) });
    await expect(call()).rejects.toThrow("Review not found");
    stubFetch({ [route]: new Response("<html>Bad gateway</html>", { status: 502 }) });
    await expect(call()).rejects.toThrow("Error: 502");
  });
});
