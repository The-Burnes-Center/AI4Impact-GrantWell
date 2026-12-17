/**
 * Journey 6: every read-only API route answers with its exact status, as the test account (the
 * Admin of MA) and without a token. API only. The grant summary read logs a view event and the profile read stamps
 * last-active, as every page load does; nothing else is written.
 *
 * Never call from here (they write, send mail, or start work): user create, delete, roles and
 * mfa-reset; /admin/grant-upload-url; NOFO rename, delete, status, summary-update, overlay PUT/DELETE and
 * promote-copy; review approve, reject, needs-reupload and close-expired; reupload-nofo and
 * reprocess-nofo; /automated-nofo-scraper; digest broadcast and POST preview; /submit-feedback;
 * /draft-generation; /ai-grant-search; PUT /notification-prefs; feature-rollout PATCH/PUT/DELETE;
 * user-documents upload-url, delete, type, relevance (it runs the check) and relevance/review;
 * POST /admin/document-reviews; user-session set_document_keys (documents.spec checks that it
 * keeps only the caller's own keys).
 */
import { randomUUID } from "node:crypto";
import { grantKey, rawCall } from "../helpers/api";
import { runInfo } from "../helpers/config";
import { expect, test } from "../helpers/fixtures";
import { tokens } from "../helpers/session";

interface Probe {
  name: string;
  method: "GET" | "POST";
  path: () => string;
  body?: () => Promise<object>;
  status: number;
  /** Checks the JSON body of the signed-in call. */
  check?: (body: any) => Promise<void>;
}

const documentKey = () => grantKey(runInfo().grantName);
const operation = (route: "/user-session" | "/user-draft", op: string, extra: object = {}): Probe => ({
  name: `POST ${route} ${op}`,
  method: "POST",
  path: () => route,
  body: async () => ({ operation: op, user_id: (await tokens()).sub, ...extra }),
  status: 200,
});
const get = (path: string | (() => string), status: number, name?: string): Probe => {
  const resolve = typeof path === "string" ? () => path : path;
  return { name: `GET ${name ?? path}`, method: "GET", path: resolve, status };
};

const READS: Probe[] = [
  get("/s3-nofo-bucket-data", 200),
  get(() => `/s3-nofo-summary?documentKey=${documentKey()}`, 200, "/s3-nofo-summary (run's grant)"),
  get(() => `/s3-nofo-questions?documentKey=${documentKey()}`, 200, "/s3-nofo-questions (run's grant)"),
  get("/user-profile", 200),
  get("/user-profile/recently-viewed", 200),
  get("/feature-rollouts/me", 200),
  get("/notification-prefs", 200),
  get("/admin/analytics", 200),
  get("/admin/processing-reviews", 200),
  ...["pending", "decided"].map(
    (status): Probe => ({
      ...get(`/admin/document-reviews?status=${status}`, 200),
      check: async (body) => expect(Array.isArray(body.reviews), "reviews array").toBe(true),
    })
  ),
  get("/user-management/users?limit=1", 200),
  {
    name: "POST /user-documents/list (own library)",
    method: "POST",
    path: () => "/user-documents/list",
    body: async () => ({}),
    status: 200,
    check: async (body) => {
      const { username } = await tokens();
      expect(Array.isArray(body.documents), "documents array").toBe(true);
      for (const doc of body.documents) expect(doc.key.startsWith(`${username}/`), `${doc.key} is the caller's`).toBe(true);
    },
  },
  operation("/user-session", "list_sessions_by_user_id"),
  operation("/user-session", "list_all_sessions_by_user_id"),
  {
    ...operation("/user-session", "get_document_keys", { session_id: randomUUID() }),
    name: "POST /user-session get_document_keys (<random id>)",
    check: async (body) => expect(body).toEqual({ document_keys: null, exists: false }),
  },
  operation("/user-draft", "list_drafts_by_user_id"),
  operation("/user-draft", "list_all_drafts_by_user_id"),
  operation("/user-draft", "list_draft_versions", { session_id: randomUUID() }),
];

const NOT_FOUND: Probe[] = [
  get(`/draft-generation-jobs/${randomUUID()}`, 404, "/draft-generation-jobs/<random id>"),
];

// A state admin may see neither site-wide counts nor a review whose grant isn't recorded as theirs.
const NOT_IN_STATE: Probe[] = [
  get("/admin/processing-metrics", 403),
  get(`/admin/processing-reviews/e2e-smoke-${randomUUID()}`, 403, "/admin/processing-reviews/<no such grant>"),
];

// Each handler checks for the Developer role before it reads or writes anything.
const DEVELOPER_ONLY: Probe[] = [
  get("/feature-rollouts/ai-grant-search", 403),
  get("/feature-rollouts/ai-grant-search/users", 403),
];

const downloadUrl = (name: string, fileName: () => Promise<string>): Probe => ({
  name: `POST /user-documents/download-url (${name})`,
  method: "POST",
  path: () => "/user-documents/download-url",
  body: async () => ({ fileName: await fileName() }),
  status: 403,
});

const NOT_YOURS: Probe[] = [
  downloadUrl("another user's key", async () => `e2e-smoke-${randomUUID()}/documents/x.txt`),
  downloadUrl("own prefix, then ..", async () => `${(await tokens()).username}/../e2e-smoke-${randomUUID()}/x.txt`),
];

const PROBES = [...READS, ...NOT_FOUND, ...NOT_IN_STATE, ...DEVELOPER_ONLY, ...NOT_YOURS];

async function expectStatus(probe: Probe, token: "none" | "user", status: number) {
  const body = token === "user" ? await probe.body?.() : undefined;
  const { status: actual, text } = await rawCall(probe.method, probe.path(), { body, token });
  expect(actual, `${probe.name} → ${actual}: ${text.slice(0, 300)}`).toBe(status);
  if (token === "user") await probe.check?.(JSON.parse(text));
}

test.describe("as the test account", () => {
  for (const probe of PROBES) {
    test(`${probe.name} → ${probe.status}`, async () => {
      await expectStatus(probe, "user", probe.status);
    });
  }
});

test.describe("without a token", () => {
  for (const probe of PROBES) {
    test(`${probe.name} → 401`, async () => {
      await expectStatus(probe, "none", 401);
    });
  }

  test("GET /unsubscribe without a token parameter → 400", async () => {
    const { status, text } = await rawCall("GET", "/unsubscribe", { token: "none" });
    expect(status, text.slice(0, 300)).toBe(400);
  });
});
