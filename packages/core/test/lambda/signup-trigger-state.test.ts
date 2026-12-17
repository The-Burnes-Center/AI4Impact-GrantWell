import { mockClient } from "aws-sdk-client-mock";
import { AdminUpdateUserAttributesCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_MARKERS } from "../../lib/monitoring/monitoring-stack";
import { confirm, loadSignupTrigger, signUp, type TriggerHandler } from "./signup-trigger-events";

const cognito = mockClient(CognitoIdentityProviderClient);

let handler: TriggerHandler;
beforeAll(async () => {
  // grantwell.us once Colorado has its own site.
  handler = await loadSignupTrigger({
    TURNSTILE_DISABLED: "true",
    SUPPORTED_STATES: JSON.stringify([
      { code: "CO", name: "Colorado" },
      { code: "MA", name: "Massachusetts" },
    ]),
    US_STATES: JSON.stringify([{ code: "CO" }, { code: "MA" }, { code: "TX" }]),
    STATE_SITES: JSON.stringify([{ state: "CO", url: "https://colorado.grantwell.us" }]),
  });
});

beforeEach(() => {
  cognito.reset();
  cognito.on(AdminUpdateUserAttributesCommand).resolves({});
});

const stateSignUp = (state: string) => signUp({ state });
const stateConfirm = (state: string, userAttributes?: Record<string, string>) => confirm({ state }, userAttributes);
const writes = () => cognito.commandCalls(AdminUpdateUserAttributesCommand).map((c) => c.args[0].input.UserAttributes);

describe("a state with its own site", () => {
  it("can't sign up here, whatever the client sends", async () => {
    for (const state of ["CO", "co", " CO "]) {
      await expect(handler(stateSignUp(state))).rejects.toThrow("Colorado has its own GrantWell. Create your account on GrantWell Colorado at colorado.grantwell.us.");
    }
  });

  it("leaves the other states' sign-up alone", async () => {
    const event = stateSignUp("MA");
    await expect(handler(event)).resolves.toBe(event);
  });

  it("isn't set on an account when the confirmation asks for it, and logs the account-setup failure", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const state of ["CO", " co "]) {
      const event = stateConfirm(state);
      await expect(handler(event)).resolves.toBe(event);
    }
    expect(cognito.calls()).toEqual([]);
    expect(errors).toHaveBeenCalledWith(LOG_MARKERS.accountSetupFailed[0], expect.anything());
  });

  it("leaves the other states' confirmation alone", async () => {
    await handler(stateConfirm("MA"));
    expect(writes()).toEqual([[{ Name: "custom:state", Value: "MA" }]]);
  });
});

describe("confirming an account that already has a state or role", () => {
  it("sets the requested state on a fresh sign-up", async () => {
    await handler(stateConfirm("MA", { email: "a@x.org" }));
    expect(writes()).toEqual([[{ Name: "custom:state", Value: "MA" }]]);
  });

  it("keeps the state and role an admin gave it before confirmation", async () => {
    for (const attributes of [
      { "custom:role": '["Admin"]', "custom:state": "CO" },
      { "custom:role": '["Admin"]' },
      { "custom:state": "CO" },
    ]) {
      const event = stateConfirm("MA", attributes);
      await expect(handler(event)).resolves.toBe(event);
    }
    expect(cognito.calls()).toHaveLength(0);
  });
});

describe("every new account's state", () => {
  it("is required at sign-up, and any US state will do", async () => {
    for (const state of ["", " ", "Massachusetts", "XX"]) {
      await expect(handler(stateSignUp(state))).rejects.toThrow("Choose your state.");
    }
    await expect(handler(signUp())).rejects.toThrow("Choose your state.");
    const event = stateSignUp(" tx ");
    await expect(handler(event)).resolves.toBe(event);
  });

  it("is saved at confirmation, whichever US state it is", async () => {
    await handler(stateConfirm("TX"));
    expect(writes()).toEqual([[{ Name: "custom:state", Value: "TX" }]]);
  });

  it("raises the alarm when a confirmation brings none", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await handler(confirm(undefined, { email: "a@x.org" }));
    expect(cognito.calls()).toEqual([]);
    expect(errors).toHaveBeenCalledWith(LOG_MARKERS.accountSetupFailed[0], expect.objectContaining({ username: "sub-1" }));
  });
});
