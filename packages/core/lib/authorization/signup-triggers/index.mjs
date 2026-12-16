import {
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { isE2EBypass } from "./e2e-bypass.mjs";
import { assertTurnstileToken } from "./turnstile.mjs";

// Bounded so a slow Cognito call ends inside the trigger's 4 s Lambda timeout.
const cognitoClient = new CognitoIdentityProviderClient({
  region: process.env.AWS_REGION || "us-east-1",
  maxAttempts: 2,
  requestHandler: { connectionTimeout: 1000, requestTimeout: 2000 },
});

const SUPPORTED_STATES = JSON.parse(process.env.SUPPORTED_STATES || "[]");
// Same as usStateCode in grantwell-shared; this stack doesn't attach the layer.
const US_STATE_CODES = new Set(
  [...JSON.parse(process.env.US_STATES || "[]"), ...SUPPORTED_STATES].map((s) => String(s.code).toUpperCase())
);

// States with their own GrantWell site: sign-up for them happens there, not here.
const STATE_SITES = new Map(
  JSON.parse(process.env.STATE_SITES || "[]").map((s) => [
    String(s.state).toUpperCase(),
    { url: s.url, name: SUPPORTED_STATES.find((st) => String(st.code).toUpperCase() === String(s.state).toUpperCase())?.name ?? s.state },
  ])
);

// Set on a deployment with no bot check; a missing secret without it still rejects (fail closed).
const BOT_CHECK_OFF = process.env.TURNSTILE_DISABLED === "true";
// A single-state deployment's code: every user belongs to it, whatever the client sends.
const SINGLE_STATE = String(process.env.SINGLE_STATE || "").toUpperCase();

function normalizeState(clientMetadata) {
  const raw = clientMetadata?.state;
  if (typeof raw !== "string") return "";
  const upper = raw.trim().toUpperCase();
  return US_STATE_CODES.has(upper) ? upper : "";
}

export const handler = async (event) => {
  if (event.triggerSource === "PreSignUp_SignUp") {
    if (!BOT_CHECK_OFF) {
      await assertTurnstileToken(
        event.request.clientMetadata,
        event.request.userContextData?.ipAddress
      );
    }

    const requested = normalizeState(event.request.clientMetadata);
    if (SINGLE_STATE) {
      if (String(event.request.clientMetadata?.state ?? "").trim() && requested !== SINGLE_STATE) {
        throw new Error("Choose a supported state.");
      }
    } else if (!requested) {
      throw new Error("Choose your state.");
    }
    const site = STATE_SITES.get(requested);
    if (site) throw new Error(`${site.name} has its own GrantWell site. Create your account at ${site.url}.`);
    return event;
  }

  if (event.triggerSource === "PreAuthentication_Authentication") {
    if (!BOT_CHECK_OFF && !(await isE2EBypass(event.request.validationData, event.request.userAttributes?.email))) {
      await assertTurnstileToken(
        event.request.validationData,
        event.request.userContextData?.ipAddress
      );
    }
    await fillInSingleState(event);
    return event;
  }

  if (event.triggerSource === "PostConfirmation_ConfirmSignUp") {
    // An account that was given a state or role before confirming keeps it: the client picks
    // ConfirmSignUp's metadata, so taking it then would let an admin choose their own state.
    const attributes = event.request.userAttributes || {};
    if (String(attributes["custom:state"] || "").trim() || String(attributes["custom:role"] || "").trim()) {
      return event;
    }
    const requested = normalizeState(event.request.clientMetadata);
    const state = SINGLE_STATE || (STATE_SITES.has(requested) ? "" : requested);
    if (!state) {
      // Logged as a failure on purpose: it trips LOG_MARKERS.accountSetupFailed, so an account left without a state alarms.
      console.error("Failed to set custom:state at confirmation", { username: event.userName, error: "no usable state was sent" });
      return event;
    }

    try {
      await cognitoClient.send(
        new AdminUpdateUserAttributesCommand({
          UserPoolId: event.userPoolId,
          Username: event.userName,
          UserAttributes: [{ Name: "custom:state", Value: state }],
        })
      );
    } catch (error) {
      console.error("Failed to set custom:state at confirmation", {
        username: event.userName,
        state,
        error: error?.message,
      });
    }
    return event;
  }

  // ConfirmForgotPassword leaves existing refresh tokens valid, and this is the only hook on that flow.
  if (event.triggerSource === "PostConfirmation_ConfirmForgotPassword") {
    try {
      await cognitoClient.send(
        new AdminUserGlobalSignOutCommand({
          UserPoolId: event.userPoolId,
          Username: event.userName,
        })
      );
    } catch (error) {
      console.error("Failed to revoke sessions after password reset", {
        username: event.userName,
        error: error?.message,
      });
    }
    return event;
  }

  return event;
};

// Keeps the stored state tidy for users from before a deployment became single-state; access
// never depends on it, since every handler reads the deployment's state there.
async function fillInSingleState(event) {
  if (!SINGLE_STATE) return;
  const current = String(event.request.userAttributes?.["custom:state"] || "").trim().toUpperCase();
  if (current === SINGLE_STATE) return;
  try {
    await cognitoClient.send(
      new AdminUpdateUserAttributesCommand({
        UserPoolId: event.userPoolId,
        Username: event.userName,
        UserAttributes: [{ Name: "custom:state", Value: SINGLE_STATE }],
      })
    );
  } catch (error) {
    console.error("Could not fill in custom:state at sign-in", {
      username: event.userName,
      error: error?.message,
    });
  }
}
