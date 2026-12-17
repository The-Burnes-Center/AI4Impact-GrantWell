import { beforeAll, describe, expect, it, vi } from "vitest";

const HANDLERS = {
  users: "user-management/users/index.mjs",
  "user profile": "user-management/user-profile/index.mjs",
  "notification preferences": "user-management/notification-prefs/index.mjs",
  "feature rollouts": "user-management/feature-rollouts/index.mjs",
  analytics: "analytics/index.mjs",
  "application outcomes": "application-outcomes/index.mjs",
  "draft generation": "draft-generation-api/index.mjs",
  "draft job status": "draft-job-status/index.mjs",
  "feedback proxy": "feedback-proxy/index.mjs",
};

const handlers: Record<string, (event: any) => Promise<{ statusCode: number; headers: Record<string, string> }>> = {};
beforeAll(async () => {
  for (const [name, value] of Object.entries({
    AWS_REGION: "us-east-1",
    USER_POOL_ID: "pool",
    ANALYTICS_TABLE_NAME: "analytics",
    USER_NOTIFICATION_PREFS_TABLE_NAME: "prefs",
    FEATURE_ROLLOUT_TABLE_NAME: "rollouts",
    OUTCOME_TABLE_NAME: "outcomes",
  }))
    vi.stubEnv(name, value);
  for (const [name, path] of Object.entries(HANDLERS)) {
    handlers[name] = (await import(`../../lib/chatbot-api/functions/${path}`)).handler;
  }
});

describe("HTTP handlers behind the API's CORS preflight", () => {
  for (const name of Object.keys(HANDLERS)) {
    it(`${name}: no OPTIONS answer of its own and only the shared CORS headers`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const res = await handlers[name]({ requestContext: { http: { method: "OPTIONS" } }, routeKey: "OPTIONS /x" });
      expect(res.statusCode).not.toBe(200);
      expect(res.headers).toEqual({ "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" });
    });
  }
});
