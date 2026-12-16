import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";

const cognito = mockClient(CognitoIdentityProviderClient);
const ddb = mockClient(DynamoDBClient);

const user = (sub: string, state: string) => ({
  Username: sub,
  Attributes: [
    { Name: "sub", Value: sub },
    { Name: "custom:state", Value: state },
  ],
});

async function load(env: Record<string, string> = {}) {
  vi.unstubAllEnvs();
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("ANALYTICS_TABLE_NAME", "analytics");
  vi.stubEnv("DRAFT_TABLE_NAME", "drafts");
  vi.stubEnv("USER_POOL_ID", "pool");
  vi.stubEnv("SUPPORTED_STATES", JSON.stringify([{ code: "MA", name: "Massachusetts" }]));
  vi.stubEnv("US_STATES", JSON.stringify([{ code: "MA", name: "Massachusetts" }, { code: "TX", name: "Texas" }]));
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.resetModules();
  return (await import("../../lib/chatbot-api/functions/analytics/index.mjs")).handler;
}

const asDeveloper = {
  requestContext: {
    http: { method: "GET" },
    authorizer: { jwt: { claims: { sub: "dev", "custom:role": '["Developer"]', "custom:state": "" } } },
  },
};

beforeEach(() => {
  cognito.reset();
  ddb.reset();
  ddb.onAnyCommand().resolves({ Items: [] });
});

describe("registered users by state", () => {
  it("counts a user from a state this deployment doesn't serve under that state, not as unassigned", async () => {
    cognito.on(ListUsersCommand).resolves({ Users: [user("a", "MA"), user("b", "TX"), user("c", "")] });
    const handler = await load();

    const res = await handler(asDeveloper);
    const body = JSON.parse(res.body);

    expect(res.statusCode).toBe(200);
    expect(body.totalRegistered).toBe(3);
    const byState = Object.fromEntries(body.usersByState.map((r: { state: string; registered: number }) => [r.state, r.registered]));
    expect(byState).toMatchObject({ MA: 1, TX: 1 });
  });

  it("on a single-state deployment counts every account under that state", async () => {
    cognito.on(ListUsersCommand).resolves({ Users: [user("a", "MA"), user("b", ""), user("c", "TX")] });
    const handler = await load({ SINGLE_STATE: "MA" });

    const body = JSON.parse((await handler(asDeveloper)).body);

    expect(body.totalRegistered).toBe(3);
    const byState = Object.fromEntries(body.usersByState.map((r: { state: string; registered: number }) => [r.state, r.registered]));
    expect(byState).toEqual({ MA: 3 });
  });
});
