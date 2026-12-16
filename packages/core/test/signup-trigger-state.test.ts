import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_MARKERS } from "../lib/monitoring/monitoring-stack";

const sent = vi.hoisted(() => [] as { input: any }[]);
vi.mock("@aws-sdk/client-cognito-identity-provider", () => {
  const command = (name: string) => ({ [name]: class { constructor(public input: any) {} } })[name];
  return {
    CognitoIdentityProviderClient: class {
      async send(cmd: { input: any }) {
        sent.push(cmd);
        return {};
      }
    },
    AdminUpdateUserAttributesCommand: command("AdminUpdateUserAttributesCommand"),
    AdminUserGlobalSignOutCommand: command("AdminUserGlobalSignOutCommand"),
  };
});

// grantwell.us once Colorado has its own site: read at load.
process.env.TURNSTILE_DISABLED = "true";
delete process.env.SINGLE_STATE;
process.env.SUPPORTED_STATES = JSON.stringify([
  { code: "CO", name: "Colorado" },
  { code: "MA", name: "Massachusetts" },
]);
process.env.US_STATES = JSON.stringify([{ code: "CO" }, { code: "MA" }, { code: "TX" }]);
process.env.STATE_SITES = JSON.stringify([{ state: "CO", url: "https://colorado.grantwell.us" }]);
const { handler } = await import("../lib/authorization/signup-triggers/index.mjs");

const signUp = (state: string) => ({ triggerSource: "PreSignUp_SignUp", request: { clientMetadata: { state } } });
const confirm = (state: string) => ({
  triggerSource: "PostConfirmation_ConfirmSignUp",
  userPoolId: "pool",
  userName: "u1",
  request: { clientMetadata: { state } },
});

beforeEach(() => {
  sent.length = 0;
});

describe("a state with its own site", () => {
  it("can't sign up here, whatever the client sends", async () => {
    for (const state of ["CO", "co", " CO "]) {
      await expect(handler(signUp(state))).rejects.toThrow("Colorado has its own GrantWell site. Create your account at https://colorado.grantwell.us.");
    }
  });

  it("leaves the other states' sign-up alone", async () => {
    const event = signUp("MA");
    await expect(handler(event)).resolves.toBe(event);
  });

  it("isn't set on an account when the confirmation asks for it, and logs the account-setup failure", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const state of ["CO", " co "]) {
      const event = confirm(state);
      await expect(handler(event)).resolves.toBe(event);
    }
    expect(sent).toEqual([]);
    expect(errors).toHaveBeenCalledWith(LOG_MARKERS.accountSetupFailed[0], expect.anything());
    errors.mockRestore();
  });

  it("leaves the other states' confirmation alone", async () => {
    await handler(confirm("MA"));
    expect(sent.map((c) => c.input.UserAttributes)).toEqual([[{ Name: "custom:state", Value: "MA" }]]);
  });
});

describe("confirming an account that already has a state or role", () => {
  const confirmWith = (state: string, userAttributes: Record<string, string>) => ({
    ...confirm(state),
    request: { clientMetadata: { state }, userAttributes },
  });

  it("sets the requested state on a fresh sign-up", async () => {
    await handler(confirmWith("MA", { email: "a@x.org" }));
    expect(sent.map((c) => c.input.UserAttributes)).toEqual([[{ Name: "custom:state", Value: "MA" }]]);
  });

  it("keeps the state and role an admin gave it before confirmation", async () => {
    for (const attributes of [
      { "custom:role": '["Admin"]', "custom:state": "CO" },
      { "custom:role": '["Admin"]' },
      { "custom:state": "CO" },
    ]) {
      const event = confirmWith("MA", attributes);
      await expect(handler(event)).resolves.toBe(event);
    }
    expect(sent).toHaveLength(0);
  });
});

describe("every new account's state", () => {
  it("is required at sign-up, and any US state will do", async () => {
    for (const state of ["", " ", "Massachusetts", "XX"]) {
      await expect(handler(signUp(state))).rejects.toThrow("Choose your state.");
    }
    await expect(handler({ triggerSource: "PreSignUp_SignUp", request: {} })).rejects.toThrow("Choose your state.");
    const event = signUp(" tx ");
    await expect(handler(event)).resolves.toBe(event);
  });

  it("is saved at confirmation, whichever US state it is", async () => {
    await handler(confirm("TX"));
    expect(sent.map((c) => c.input.UserAttributes)).toEqual([[{ Name: "custom:state", Value: "TX" }]]);
  });

  it("raises the alarm when a confirmation brings none", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await handler({ ...confirm(""), request: { userAttributes: { email: "a@x.org" } } });
    expect(sent).toEqual([]);
    expect(errors).toHaveBeenCalledWith(LOG_MARKERS.accountSetupFailed[0], expect.objectContaining({ username: "u1" }));
    errors.mockRestore();
  });
});
