// Cognito's invitation and verification emails name the deployment's app, not GrantWell.
import { beforeAll, describe, expect, it } from "vitest";
import { resourcesIn, synthVariant } from "./variant-synth";

let pool: any;
beforeAll(() => {
  const out = synthVariant("{ ...i, branding: { ...i.branding, appName: 'Example Grants' } }");
  pool = Object.values(resourcesIn(out)).find((r) => r.Type === "AWS::Cognito::UserPool")!.Properties;
}, 300_000);

describe("Cognito emails", () => {
  it("send from the app's name", () => {
    expect(pool.EmailConfiguration.From).toMatch(/^Example Grants <[^>]+>$/);
  });

  it("name the app in the invitation", () => {
    const invite = pool.AdminCreateUserConfig.InviteMessageTemplate;
    expect(invite.EmailSubject).toBe("Your Example Grants account is ready");
    expect(invite.EmailMessage).toContain("An account has been created for you on Example Grants.");
    expect(invite.EmailMessage).toMatch(/The Example Grants Team$/);
    expect(invite.EmailMessage).not.toContain("GrantWell");
  });

  it("name the app in the verification code email", () => {
    const verify = pool.VerificationMessageTemplate;
    expect(verify.EmailSubject).toBe("Your Example Grants verification code");
    expect(verify.EmailMessage).toContain("Your Example Grants verification code is <strong>{####}</strong>");
    expect(verify.EmailMessage).toContain("Enter this code in Example Grants to confirm it was you.");
    expect(verify.EmailMessage).not.toContain("GrantWell");
  });
});
