import { mockClient } from "aws-sdk-client-mock";
import { AdminUpdateUserAttributesCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { confirm, loadSignupTrigger, signIn, signUp, type TriggerHandler } from "./signup-trigger-events";

const cognito = mockClient(CognitoIdentityProviderClient);

let handler: TriggerHandler;
beforeAll(async () => {
  // A single-state deployment with the bot check off, as MA runs.
  handler = await loadSignupTrigger({
    TURNSTILE_DISABLED: "true",
    SINGLE_STATE: "MA",
    SUPPORTED_STATES: JSON.stringify([{ code: "MA", name: "Massachusetts" }]),
  });
});

const siteverify = vi.fn();
beforeEach(() => {
  cognito.reset();
  cognito.on(AdminUpdateUserAttributesCommand).resolves({});
  vi.stubEnv("TURNSTILE_SECRET_KEY", undefined);
  siteverify.mockReset();
  vi.stubGlobal("fetch", siteverify);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const maSignIn = (state?: string, role?: string) =>
  signIn({ email: "a@mass.gov", ...(state !== undefined && { "custom:state": state }), ...(role && { "custom:role": role }) });
const writes = () => cognito.commandCalls(AdminUpdateUserAttributesCommand).map((c) => c.args[0].input.UserAttributes);

describe("Turnstile off", () => {
  it("lets sign-up and sign-in through without a token and never calls Cloudflare", async () => {
    const event = signUp({});
    await expect(handler(event)).resolves.toBe(event);
    await expect(handler(maSignIn("MA"))).resolves.toBeTruthy();
    expect(siteverify).not.toHaveBeenCalled();
  });
});

describe("single state", () => {
  it("gives a new user the state whatever the client sent", async () => {
    await handler(confirm({}));
    expect(writes()).toEqual([[{ Name: "custom:state", Value: "MA" }]]);
  });

  it("fills in a missing or other state at sign-in, for every role", async () => {
    for (const [state, role] of [[undefined, undefined], ["", '["Admin"]'], ["Massachusetts", '["Developer"]']] as const) {
      cognito.resetHistory();
      await handler(maSignIn(state, role));
      expect(writes()).toEqual([[{ Name: "custom:state", Value: "MA" }]]);
    }
  });

  it("makes no Cognito call when the state is already set", async () => {
    await handler(maSignIn("MA", '["Admin"]'));
    expect(cognito.calls()).toEqual([]);
  });

  it("still signs the user in when filling in the state fails", async () => {
    cognito.on(AdminUpdateUserAttributesCommand).rejects(new Error("throttled"));
    const event = maSignIn("");
    await expect(handler(event)).resolves.toBe(event);
    expect(console.error).toHaveBeenCalledWith("Could not fill in custom:state at sign-in", expect.anything());
  });

  it("rejects sign-up with another state", async () => {
    await expect(handler(signUp({ state: "RI" }))).rejects.toThrow(/supported state/);
  });
});
