import { describe, expect, it, vi } from "vitest";
import { json, stubFetch } from "../../test/fetch-routes";
import { testConfig } from "../../test/render";
import { GrantsClient, listedGrantFacts, summaryGrantFacts } from "./grants-client";
import { ProcessingReviewsClient } from "./processing-reviews-client";
import { AnalyticsClient } from "./analytics-client";
import { AccessDeniedError } from "./request";
import { ACCESS_DENIED_EVENT } from "../access-denied";
import type { NOFO } from "../types/nofo";

const client = () => new ProcessingReviewsClient(testConfig);
const grants = () => new GrantsClient(testConfig);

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

describe("GrantsClient.getGrants", () => {
  it("maps each listed row to a grant", async () => {
    stubFetch({
      "GET /s3-nofo-bucket-data": json({
        nofoData: [
          { name: "Bridge Grant", status: "active", grant_type: "federal", expiration_date: "2026-12-15", is_rolling: false },
          { name: "Road Fund", status: "archived", state: "ma", scope: "state" },
        ],
      }),
    });
    const list = await grants().getGrants();
    expect(list.map((g) => [g.id, g.name, g.status, g.grantType, g.state])).toEqual([
      [0, "Bridge Grant", "active", "federal", null],
      [1, "Road Fund", "archived", null, "MA"],
    ]);
  });

  it("is empty when the response lists nothing", async () => {
    stubFetch({ "GET /s3-nofo-bucket-data": json({}) });
    await expect(grants().getGrants()).resolves.toEqual([]);
  });
});

describe("a 403 ACCESS_DENIED_STATE", () => {
  const DENIED = { error: "ACCESS_DENIED_STATE", message: "This grant belongs to another state.", userState: "MA" };

  it.each<[string, string, () => Promise<unknown>]>([
    ["the grant summary", "GET /s3-nofo-summary", () => grants().getNOFOSummary("Road Fund")],
    ["the grant questions", "GET /s3-nofo-questions", () => grants().getNOFOQuestions("Road Fund")],
  ])("on %s opens the access-denied dialog and throws AccessDeniedError", async (_what, route, call) => {
    stubFetch({ [route]: json(DENIED, 403) });
    const heard = vi.fn();
    window.addEventListener(ACCESS_DENIED_EVENT, heard);
    try {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AccessDeniedError);
      expect(error).toMatchObject({ status: 403, message: "This grant belongs to another state.", body: DENIED });
      expect(heard).toHaveBeenCalledTimes(1);
      expect((heard.mock.calls[0][0] as CustomEvent).detail).toEqual(DENIED);
    } finally {
      window.removeEventListener(ACCESS_DENIED_EVENT, heard);
    }
  });

  it("is not raised by another 403", async () => {
    stubFetch({ "GET /s3-nofo-summary": json({ message: "Forbidden" }, 403) });
    const heard = vi.fn();
    window.addEventListener(ACCESS_DENIED_EVENT, heard);
    try {
      const error = await grants().getNOFOSummary("Road Fund").catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(AccessDeniedError);
      expect(heard).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(ACCESS_DENIED_EVENT, heard);
    }
  });
});

describe("GrantsClient.searchGrants", () => {
  it("posts the query and whether it was committed", async () => {
    const net = stubFetch({ "POST /ai-grant-search": json({ results: [], query: "roads", searchTimeMs: 12 }) });
    await expect(grants().searchGrants("roads", true)).resolves.toEqual({ results: [], query: "roads", searchTimeMs: 12 });
    expect(net.last("POST /ai-grant-search").body).toEqual({ query: "roads", committed: true });
    expect(net.last("POST /ai-grant-search").headers.get("Authorization")).toMatch(/^Bearer /);
  });

  it("says the status when the search fails", async () => {
    stubFetch({ "POST /ai-grant-search": json({ message: "boom" }, 500) });
    await expect(grants().searchGrants("roads", false)).rejects.toThrow("Search failed (500)");
  });
});

describe("summaryGrantFacts", () => {
  it("reads the facts beside the summary", () => {
    expect(summaryGrantFacts({ data: {}, grant_type: "state", expiration_date: "2026-12-15", is_rolling: false })).toEqual({
      grantType: "state",
      expirationDate: "2026-12-15",
      isRolling: false,
    });
  });

  it("reads a grant with no type or deadline as no facts of either", () => {
    expect(summaryGrantFacts({ data: {}, grant_type: null, expiration_date: null, is_rolling: true })).toEqual({
      grantType: null,
      expirationDate: null,
      isRolling: true,
    });
  });

  it("is null from an API that does not send them", () => {
    expect(summaryGrantFacts({ data: { GrantName: "Bridge Grant" } })).toBeNull();
    expect(summaryGrantFacts(null)).toBeNull();
  });
});

describe("listedGrantFacts", () => {
  it("finds the grant by name", () => {
    const list: NOFO[] = [{ id: 0, name: "Bridge Grant", status: "active", grantType: "federal", expirationDate: null, isRolling: true }];
    expect(listedGrantFacts(list, "Bridge Grant")).toEqual({ grantType: "federal", expirationDate: null, isRolling: true });
    expect(listedGrantFacts(list, "Road Fund")).toBeNull();
  });
});

describe("GrantsClient.getUploadURL", () => {
  it("asks the admin grant upload route for a URL, with the state only for a state grant", async () => {
    const net = stubFetch({ "POST /admin/grant-upload-url": json({ signedUrl: "https://s3.test/put" }) });
    await expect(grants().getUploadURL("Bridge Grant/NOFO.pdf", "application/pdf", "state", "MA")).resolves.toEqual({
      signedUrl: "https://s3.test/put",
      grantDetailsSaved: false,
    });
    expect(net.last("POST /admin/grant-upload-url").body).toEqual({ fileName: "Bridge Grant/NOFO.pdf", fileType: "application/pdf", scope: "state", state: "MA" });
    await grants().getUploadURL("Bridge Grant/NOFO.pdf", "application/pdf", "federal", "MA");
    expect(net.last("POST /admin/grant-upload-url").body).toEqual({ fileName: "Bridge Grant/NOFO.pdf", fileType: "application/pdf", scope: "federal" });
  });

  it("sends the grant's details with the request and says whether the API saved them", async () => {
    const net = stubFetch({ "POST /admin/grant-upload-url": json({ signedUrl: "https://s3.test/put", grantDetailsSaved: true }) });
    const details = { grantType: "quasi" as const, category: "Energy", agency: "DOER", isRolling: true };
    await expect(grants().getUploadURL("Bridge Grant/NOFO.pdf", "application/pdf", "federal", undefined, details)).resolves.toEqual({
      signedUrl: "https://s3.test/put",
      grantDetailsSaved: true,
    });
    expect(net.last("POST /admin/grant-upload-url").body).toEqual({
      fileName: "Bridge Grant/NOFO.pdf",
      fileType: "application/pdf",
      scope: "federal",
      ...details,
    });
  });
});
