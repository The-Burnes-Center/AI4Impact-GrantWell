import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_REJECTED, loadSignupTrigger, signIn, signUp, type TriggerHandler } from "./signup-trigger-events";

const ssm = mockClient(SSMClient);

const PARAM = "/grantwell-generic-dev/e2e/turnstile-bypass";
const TOKEN = "a".repeat(64);
const TEST_EMAIL = "e2e-dev@grantwell.invalid";

const siteverify = vi.fn();

let handler: TriggerHandler;
let resetE2EBypassCache: () => void;
beforeAll(async () => {
  handler = await loadSignupTrigger();
  ({ resetE2EBypassCache } = await import("../../lib/authorization/signup-triggers/e2e-bypass.mjs"));
});

const bypassSignIn = (email: string, token: string) => signIn({ email }, { turnstileToken: token });
const parameterReads = () => ssm.commandCalls(GetParameterCommand);

beforeEach(() => {
  resetE2EBypassCache();
  vi.stubEnv("TURNSTILE_SECRET_KEY", "secret");
  vi.stubEnv("E2E_BYPASS_PARAM", PARAM);
  vi.stubEnv("E2E_TEST_EMAILS", TEST_EMAIL);
  ssm.reset();
  ssm.on(GetParameterCommand).resolves({ Parameter: { Value: TOKEN } });
  // Cloudflare refuses every token here, so passing means the bypass was taken.
  siteverify.mockReset().mockResolvedValue({ ok: true, json: async () => ({ success: false }) });
  vi.stubGlobal("fetch", siteverify);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the dev-only Turnstile bypass on sign-in", () => {
  it("lets an allowlisted test account in with the SSM token, without calling Cloudflare", async () => {
    const event = bypassSignIn(TEST_EMAIL, TOKEN);
    await expect(handler(event)).resolves.toBe(event);
    expect(siteverify).not.toHaveBeenCalled();
    expect(parameterReads()[0].args[0].input).toEqual({ Name: PARAM, WithDecryption: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("turnstile-e2e-bypass"));
  });

  it("matches the address case-insensitively and reads SSM once per container", async () => {
    await handler(bypassSignIn(TEST_EMAIL.toUpperCase(), TOKEN));
    await handler(bypassSignIn(TEST_EMAIL, TOKEN));
    expect(parameterReads()).toHaveLength(1);
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("does nothing for a real address, and never reads SSM for it", async () => {
    await expect(handler(bypassSignIn("someone@grantwell.us", TOKEN))).rejects.toThrow(BOT_REJECTED);
    expect(siteverify).toHaveBeenCalledTimes(1);
    expect(parameterReads()).toHaveLength(0);
  });

  it("does nothing for an allowlisted address outside @grantwell.invalid", async () => {
    vi.stubEnv("E2E_TEST_EMAILS", `${TEST_EMAIL},someone@grantwell.us`);
    await expect(handler(bypassSignIn("someone@grantwell.us", TOKEN))).rejects.toThrow(BOT_REJECTED);
    expect(parameterReads()).toHaveLength(0);
  });

  it("does nothing for a .invalid address that isn't allowlisted", async () => {
    await expect(handler(bypassSignIn("other@grantwell.invalid", TOKEN))).rejects.toThrow(BOT_REJECTED);
    expect(parameterReads()).toHaveLength(0);
  });

  it("rejects a wrong token for the test account", async () => {
    await expect(handler(bypassSignIn(TEST_EMAIL, "b".repeat(64)))).rejects.toThrow(BOT_REJECTED);
    await expect(handler(bypassSignIn(TEST_EMAIL, "short"))).rejects.toThrow(BOT_REJECTED);
    expect(siteverify).toHaveBeenCalledTimes(2);
  });

  it("is unreachable without E2E_BYPASS_PARAM, as on prod", async () => {
    vi.stubEnv("E2E_BYPASS_PARAM", undefined);
    await expect(handler(bypassSignIn(TEST_EMAIL, TOKEN))).rejects.toThrow(BOT_REJECTED);
    expect(parameterReads()).toHaveLength(0);
    expect(siteverify).toHaveBeenCalledTimes(1);
  });

  it("falls back to the real check when the parameter can't be read, and retries next time", async () => {
    ssm.on(GetParameterCommand)
      .rejectsOnce(Object.assign(new Error("gone"), { name: "ParameterNotFound" }))
      .resolves({ Parameter: { Value: TOKEN } });
    await expect(handler(bypassSignIn(TEST_EMAIL, TOKEN))).rejects.toThrow(BOT_REJECTED);
    await expect(handler(bypassSignIn(TEST_EMAIL, TOKEN))).resolves.toBeDefined();
    expect(parameterReads()).toHaveLength(2);
  });

  it("does not apply to sign-up", async () => {
    const event = { ...signUp(), request: { userAttributes: { email: TEST_EMAIL }, clientMetadata: { turnstileToken: TOKEN } } };
    await expect(handler(event)).rejects.toThrow(BOT_REJECTED);
    expect(parameterReads()).toHaveLength(0);
  });
});

describe("without TURNSTILE_DISABLED", () => {
  it("still rejects sign-in when the secret is missing (fails closed)", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", undefined);
    await expect(handler(signIn({ email: "someone@example.com" }, { turnstileToken: "t" }))).rejects.toThrow();
    expect(siteverify).not.toHaveBeenCalled();
  });
});
