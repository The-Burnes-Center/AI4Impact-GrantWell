import { mockClient } from "aws-sdk-client-mock";
import {
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  AdminUpdateUserAttributesCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient, QueryCommand } from "@aws-sdk/client-dynamodb";
import { ListObjectVersionsCommand, S3Client } from "@aws-sdk/client-s3";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cognito = mockClient(CognitoIdentityProviderClient);
const ddb = mockClient(DynamoDBClient);
const s3 = mockClient(S3Client);

const ENV = {
  USER_POOL_ID: "pool",
  SUPPORTED_STATES: JSON.stringify([{ code: "MA" }, { code: "RI" }]),
  CHAT_HISTORY_TABLE_NAME: "chats",
  DRAFT_TABLE_NAME: "drafts",
  DRAFT_VERSION_TABLE_NAME: "versions",
  ANALYTICS_TABLE_NAME: "analytics",
  USER_NOTIFICATION_PREFS_TABLE_NAME: "prefs",
  USER_DOCUMENTS_BUCKET: "user-docs",
  OUTCOME_TABLE_NAME: "outcomes",
};

async function load(env: Record<string, string> = {}) {
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries({ ...ENV, ...env })) vi.stubEnv(k, v);
  vi.resetModules();
  return (await import("../../lib/chatbot-api/functions/user-management/users/index.mjs")).handler;
}

const ACTORS = {
  developer: { roles: ["Developer"], state: "" },
  moderator: { roles: ["Moderator"], state: "" },
  statelessAdmin: { roles: ["Admin"], state: "" },
  stateAdmin: { roles: ["Admin"], state: "MA" },
} as const;
type Actor = keyof typeof ACTORS;

type Account = { roles: string[]; state: string };
const TARGETS: Record<string, Account> = {
  user: { roles: ["User"], state: "MA" },
  statelessUser: { roles: ["User"], state: "" },
  maAdmin: { roles: ["Admin"], state: "MA" },
  statelessAdmin: { roles: ["Admin"], state: "" },
  moderator: { roles: ["Moderator"], state: "" },
  developer: { roles: ["Developer"], state: "" },
};

const cognitoUser = (username: string, account: Account, status = "CONFIRMED") => ({
  Username: username,
  UserStatus: status,
  Enabled: true,
  Attributes: [
    { Name: "sub", Value: `sub-${username}` },
    { Name: "email", Value: `${username}@x.org` },
    { Name: "custom:role", Value: JSON.stringify(account.roles) },
    { Name: "custom:state", Value: account.state },
  ],
});

// The pool: the target plus enough other developers and moderators that the last-admin guard
// stays out of the way unless a test shrinks it.
function servePool(
  target: Account,
  others: Account[] = [TARGETS.developer, TARGETS.developer, TARGETS.moderator, TARGETS.moderator],
  status = "CONFIRMED"
) {
  const { Attributes, ...rest } = cognitoUser("target", target, status);
  cognito.on(AdminGetUserCommand).resolves({ ...rest, UserAttributes: Attributes });
  const pool = [cognitoUser("target", target), ...others.map((a, i) => cognitoUser(`other${i}`, a))];
  cognito.on(ListUsersCommand).callsFake((input) => {
    const start = Number(input.PaginationToken ?? 0);
    const end = start + 60;
    return { Users: pool.slice(start, end), PaginationToken: end < pool.length ? String(end) : undefined };
  });
  cognito.on(AdminUpdateUserAttributesCommand).resolves({});
  cognito.on(AdminDeleteUserCommand).resolves({});
}

const call = (handler: any, actor: Actor, method: string, routeKey: string, body?: unknown, context?: unknown) =>
  handler(
    {
      routeKey,
      pathParameters: { username: "target" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      requestContext: {
        http: { method },
        authorizer: {
          jwt: {
            claims: {
              "cognito:username": "actor",
              sub: "sub-actor",
              "custom:role": JSON.stringify(ACTORS[actor].roles),
              "custom:state": ACTORS[actor].state,
            },
          },
        },
      },
    },
    context
  ).then((r: { statusCode: number; body: string }) => ({ status: r.statusCode, body: JSON.parse(r.body) }));

const patch = (handler: any, actor: Actor, body: unknown, context?: unknown) =>
  call(handler, actor, "PATCH", "PATCH /user-management/users/{username}/roles", body, context);
const remove = (handler: any, actor: Actor, context?: unknown) =>
  call(handler, actor, "DELETE", "DELETE /user-management/users/{username}", undefined, context);

const written = () => {
  const calls = cognito.commandCalls(AdminUpdateUserAttributesCommand);
  return calls.length ? Object.fromEntries(calls[0].args[0].input.UserAttributes!.map((a) => [a.Name, a.Value])) : null;
};

beforeEach(() => {
  cognito.reset();
  ddb.reset();
  s3.reset();
  ddb.onAnyCommand().resolves({});
  ddb.on(QueryCommand).resolves({ Items: [] });
  s3.on(ListObjectVersionsCommand).resolves({});
});

describe("an admin always has a state", () => {
  describe("the role editor", () => {
    it.each<[Actor, string, Record<string, unknown>, number]>([
      // An admin with no state would have no authority, so nobody may make one.
      ["moderator", "statelessUser", { rolePreset: "admin" }, 400],
      ["moderator", "statelessUser", { rolePreset: "admin", state: "" }, 400],
      ["moderator", "maAdmin", { state: "" }, 400],
      ["moderator", "user", { rolePreset: "admin", state: "" }, 400],
      ["developer", "statelessUser", { rolePreset: "admin" }, 400],
      ["developer", "maAdmin", { state: "" }, 400],
      ["stateAdmin", "maAdmin", { state: "" }, 403],
      ["stateAdmin", "user", { rolePreset: "admin", state: "" }, 403],
      // The same changes with a state are fine.
      ["moderator", "statelessUser", { rolePreset: "admin", state: "RI" }, 200],
      ["moderator", "maAdmin", { state: "RI" }, 200],
      ["developer", "statelessUser", { rolePreset: "admin", state: "MA" }, 200],
      ["stateAdmin", "user", { rolePreset: "admin" }, 200],
      ["stateAdmin", "statelessUser", { rolePreset: "admin" }, 403],
      // An admin with no state manages nobody.
      ["statelessAdmin", "user", { rolePreset: "admin" }, 403],
      ["statelessAdmin", "statelessUser", { rolePreset: "admin", state: "MA" }, 403],
    ])("%s on a %s with %j gets %i", async (actor, target, body, status) => {
      const handler = await load();
      servePool(TARGETS[target]);
      const res = await patch(handler, actor, body);
      expect(res.status).toBe(status);
      if (status === 400) expect(res.body.message).toBe("Choose a state for an admin.");
      if (status !== 200) expect(written()).toBeNull();
    });

    it("keeps a state admin's promotion in their state", async () => {
      const handler = await load();
      servePool(TARGETS.user);
      expect((await patch(handler, "stateAdmin", { rolePreset: "admin" })).status).toBe(200);
      expect(written()).toEqual({ "custom:role": '["Admin"]', "custom:state": "MA" });
    });
  });

  describe("managing accounts", () => {
    it.each<[Actor, string]>([
      ["moderator", "moderator"],
      ["moderator", "developer"],
      ["stateAdmin", "statelessAdmin"],
      ["statelessAdmin", "user"],
      ["statelessAdmin", "statelessAdmin"],
    ])("refuses %s changing, deleting or resetting a %s", async (actor, target) => {
      const handler = await load();
      servePool(TARGETS[target]);
      expect((await patch(handler, actor, { rolePreset: "user" })).status).toBe(403);
      expect((await patch(handler, actor, { state: "MA" })).status).toBe(403);
      expect((await remove(handler, actor)).status).toBe(403);
      expect((await call(handler, actor, "POST", "POST /user-management/users/{username}/mfa-reset")).status).toBe(403);
      expect(written()).toBeNull();
      expect(cognito.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    });

    it("lets a moderator give a stateless admin a state, demote or delete them", async () => {
      const handler = await load();
      servePool(TARGETS.statelessAdmin);
      expect((await patch(handler, "moderator", { state: "MA" })).status).toBe(200);
      expect((await patch(handler, "moderator", { rolePreset: "user" })).status).toBe(400);
      expect((await patch(handler, "moderator", { rolePreset: "user", state: "MA" })).status).toBe(200);
      expect((await remove(handler, "moderator")).status).toBe(200);
      expect(cognito.commandCalls(AdminDeleteUserCommand)).toHaveLength(1);
    });

    it("still lets a moderator manage a state-scoped admin", async () => {
      const handler = await load();
      servePool(TARGETS.maAdmin);
      expect((await patch(handler, "moderator", { rolePreset: "user" })).status).toBe(200);
      expect((await remove(handler, "moderator")).status).toBe(200);
    });
  });

  describe("on a single-state deployment", () => {
    const single = { SINGLE_STATE: "MA", SUPPORTED_STATES: JSON.stringify([{ code: "MA" }]) };

    it("treats an admin with no state as an admin of the state", async () => {
      const handler = await load(single);
      servePool(TARGETS.statelessUser);
      expect((await patch(handler, "statelessAdmin", { rolePreset: "admin" })).status).toBe(200);
      expect(written()).toEqual({ "custom:role": '["Admin"]', "custom:state": "MA" });
    });

    it("lets a developer edit a stateless admin and pins them to the state", async () => {
      const handler = await load(single);
      servePool(TARGETS.statelessAdmin, [TARGETS.developer]);
      expect((await patch(handler, "developer", { rolePreset: "admin" })).status).toBe(200);
      expect(written()).toEqual({ "custom:role": '["Admin"]', "custom:state": "MA" });
    });
  });
});

describe("an account that hasn't confirmed its email", () => {
  it.each<Actor>(["developer", "moderator", "stateAdmin"])("keeps its role and state unchanged for a %s", async (actor) => {
    const handler = await load();
    servePool(TARGETS.user, undefined, "UNCONFIRMED");
    for (const body of [{ rolePreset: "admin" }, { state: "MA" }, { rolePreset: "admin", state: "MA" }]) {
      const res = await patch(handler, actor, body);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/hasn't confirmed their email/);
    }
    expect(written()).toBeNull();
  });

  it("can still be deleted", async () => {
    const handler = await load();
    servePool(TARGETS.user, undefined, "UNCONFIRMED");
    expect((await remove(handler, "moderator")).status).toBe(200);
  });
});

describe("last developer and moderator guard", () => {
  it("refuses removing the last moderator, not counting stateless admins", async () => {
    const handler = await load();
    servePool(TARGETS.moderator, [TARGETS.developer, TARGETS.statelessAdmin]);
    expect((await patch(handler, "developer", { rolePreset: "user", state: "MA" })).status).toBe(409);
    expect((await remove(handler, "developer")).status).toBe(409);
    expect(written()).toBeNull();
  });

  it("allows it while another moderator remains", async () => {
    const handler = await load();
    servePool(TARGETS.moderator, [TARGETS.developer, TARGETS.moderator]);
    expect((await patch(handler, "developer", { rolePreset: "user" })).status).toBe(400);
    expect((await patch(handler, "developer", { rolePreset: "user", state: "MA" })).status).toBe(200);
  });

  it("refuses removing the last developer", async () => {
    const handler = await load();
    servePool(TARGETS.developer, [TARGETS.moderator]);
    expect((await patch(handler, "developer", { rolePreset: "moderator" })).status).toBe(409);
    expect((await remove(handler, "developer")).status).toBe(409);
  });

  it("counts past 50 pages", async () => {
    const handler = await load();
    const users = Array.from({ length: 3100 }, () => TARGETS.user);
    servePool(TARGETS.moderator, [...users, TARGETS.moderator, TARGETS.developer]);
    expect((await remove(handler, "developer")).status).toBe(200);
    expect(cognito.commandCalls(ListUsersCommand).length).toBeGreaterThan(50);

    cognito.reset();
    servePool(TARGETS.moderator, [...users, TARGETS.developer]);
    expect((await remove(handler, "developer")).status).toBe(409);
  });

  it("refuses the change when time runs out before every account is counted", async () => {
    const handler = await load();
    servePool(TARGETS.moderator, [...Array.from({ length: 300 }, () => TARGETS.user), TARGETS.moderator]);
    let remaining = 30000;
    const context = { getRemainingTimeInMillis: () => (remaining -= 5000) };
    const res = await remove(handler, "developer", context);
    expect(res.status).toBe(503);
    expect(cognito.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });
});

describe("making someone a moderator", () => {
  it("clears a stored state that isn't a state code", async () => {
    servePool({ roles: ["User"], state: "Massachusetts" });
    const handler = await load();

    const res = await patch(handler, "developer", { rolePreset: "moderator" });

    expect(res.status).toBe(200);
    expect(written()).toMatchObject({ "custom:state": "" });
  });
});
