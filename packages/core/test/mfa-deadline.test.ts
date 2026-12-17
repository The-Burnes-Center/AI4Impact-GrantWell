import { beforeAll, describe, expect, it } from "vitest";
import { ENVS, outDir } from "../scripts/synth-ci.mjs";
import { validateInstanceConfig } from "../lib/config/instance-config";
import { configFor, loadGenericInstances, resourceListIn, stagedInstance } from "./variant-synth";

beforeAll(loadGenericInstances);

const resources = (env: keyof typeof ENVS) => resourceListIn(outDir(env));

describe("auth.mfaDeadline", () => {
  it("is midnight Eastern on 2026-11-02 for Generic prod, whose pool now requires MFA", () => {
    expect(configFor("prod").auth.mfaDeadline).toBe("2026-11-02T00:00:00-05:00");
    expect(Date.parse(configFor("prod").auth.mfaDeadline!)).toBe(Date.UTC(2026, 10, 2, 5));
    expect(configFor("prod").auth.mfaRequired).toBe(true);
    const pools = resources("prod").filter((r) => r.Type === "AWS::Cognito::UserPool");
    expect(pools.map((p) => p.Properties?.MfaConfiguration)).toEqual(["ON"]);
  });

  it("must parse and carry an offset", () => {
    const base = configFor("prod");
    const withDeadline = (mfaDeadline: string) => ({ ...base, auth: { ...base.auth, mfaDeadline } });
    expect(() => validateInstanceConfig(withDeadline("2026-11-02T00:00:00Z"))).not.toThrow();
    expect(() => validateInstanceConfig(withDeadline("2026-11-02T00:00:00"))).toThrow(/mfaDeadline/);
    expect(() => validateInstanceConfig(withDeadline("November 2"))).toThrow(/mfaDeadline/);
  });
});

describe("auth.mfaRequired", () => {
  it("is staged for the UI only where the pool requires MFA", () => {
    expect(stagedInstance(outDir("prod")).mfaRequired).toBe(true);
    expect(configFor("dev").auth.mfaRequired).toBe(false);
    expect(stagedInstance(outDir("dev"))).not.toHaveProperty("mfaRequired");
  });
});

describe.each(["prod", "dev"] as const)("MFA reset on %s", (env) => {
  it("lets the user-management function delete authenticators and sign users out", () => {
    const actions = resources(env)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .flatMap((p) => p.Properties.PolicyDocument.Statement as any[])
      .flatMap((s) => [s.Action].flat())
      .filter((a) => typeof a === "string");
    expect(actions).toContain("cognito-idp:AdminDeleteSoftwareToken");
    expect(actions).toContain("cognito-idp:AdminUserGlobalSignOut");
  });

  it("routes POST /user-management/users/{username}/mfa-reset through the authorizer", () => {
    const route = resources(env).find(
      (r) => r.Type === "AWS::ApiGatewayV2::Route" && r.Properties.RouteKey === "POST /user-management/users/{username}/mfa-reset"
    );
    expect(route).toBeDefined();
    expect(route!.Properties.AuthorizationType).toBe("JWT");
  });
});
