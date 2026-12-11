import { mockClient } from "aws-sdk-client-mock";
import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_MARKERS } from "../../lib/monitoring/monitoring-stack";

const cognito = mockClient(CognitoIdentityProviderClient);

const account = (sub: string, attrs: Record<string, string>, status = "CONFIRMED") => ({
  Username: sub,
  UserStatus: status,
  Attributes: [{ Name: "sub", Value: sub }, ...Object.entries(attrs).map(([Name, Value]) => ({ Name, Value }))],
});

async function load(env: Record<string, string> = {}) {
  vi.unstubAllEnvs();
  const base = {
    USER_POOL_ID: "pool",
    SUPPORTED_STATES: JSON.stringify([{ code: "MA", name: "Massachusetts" }]),
    US_STATES: JSON.stringify([{ code: "MA", name: "Massachusetts" }, { code: "TX", name: "Texas" }]),
  };
  for (const [k, v] of Object.entries({ ...base, ...env })) vi.stubEnv(k, v);
  vi.resetModules();
  return import("../../lib/monitoring/functions/account-state-check/index.mjs");
}

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  cognito.reset();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("daily account state check", () => {
  it("logs each account that breaks the rule, across pages, by sub", async () => {
    const { handler, FAILURE_MARKER } = await load();
    expect(LOG_MARKERS.accountStateBroken).toEqual([FAILURE_MARKER]);
    cognito
      .on(ListUsersCommand)
      .resolvesOnce({
        Users: [
          account("ok-user", { "custom:state": "TX" }),
          account("no-state", {}),
          account("ok-admin", { "custom:role": '["Admin"]', "custom:state": "MA" }),
        ],
        PaginationToken: "next",
      })
      .resolvesOnce({
        Users: [
          account("tx-admin", { "custom:role": '["Admin"]', "custom:state": "TX" }),
          account("ma-moderator", { "custom:role": '["Moderator"]', "custom:state": "MA" }),
          account("moderator", { "custom:role": '["Moderator","PlatformAdmin"]' }),
          account("pending", {}, "UNCONFIRMED"),
        ],
      });

    expect(await handler()).toEqual({ checked: 6, broken: 3 });
    expect(cognito.commandCalls(ListUsersCommand)[1].args[0].input.PaginationToken).toBe("next");
    expect(errors.mock.calls.map(([line]) => line)).toEqual([
      `${FAILURE_MARKER} no-state: Choose a state for this user.`,
      `${FAILURE_MARKER} tx-admin: Choose a state for an admin.`,
      `${FAILURE_MARKER} ma-moderator: Moderators cannot be scoped to a state`,
    ]);
  });

  it("finds nothing to report on a single-state deployment but a moderator", async () => {
    const { handler } = await load({ SINGLE_STATE: "MA" });
    cognito.on(ListUsersCommand).resolves({
      Users: [account("blank", {}), account("admin", { "custom:role": '["Admin"]' }), account("mod", { "custom:role": '["Moderator"]' })],
    });
    expect(await handler()).toEqual({ checked: 3, broken: 1 });
  });
});
