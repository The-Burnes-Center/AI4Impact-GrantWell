import { vi } from "vitest";

export type TriggerHandler = (event: any) => Promise<any>;

export const BOT_REJECTED = "Bot verification failed. Reload the page and try again.";

const LOAD_TIME_ENV = ["SUPPORTED_STATES", "US_STATES", "STATE_SITES", "TURNSTILE_DISABLED", "SINGLE_STATE"] as const;

/** The signup-trigger handler, loaded with `env`; any load-time variable not given is unset. */
export async function loadSignupTrigger(env: Partial<Record<(typeof LOAD_TIME_ENV)[number], string>> = {}): Promise<TriggerHandler> {
  vi.resetModules();
  for (const name of LOAD_TIME_ENV) vi.stubEnv(name, env[name]);
  return (await import("../../lib/authorization/signup-triggers/index.mjs")).handler;
}

const base = { userPoolId: "pool", userName: "sub-1" };

export const signUp = (clientMetadata?: Record<string, unknown>, ipAddress?: string) => ({
  ...base,
  triggerSource: "PreSignUp_SignUp",
  request: { ...(clientMetadata && { clientMetadata }), ...(ipAddress && { userContextData: { ipAddress } }) },
});

export const signIn = (userAttributes: Record<string, string>, validationData: Record<string, unknown> = {}) => ({
  ...base,
  triggerSource: "PreAuthentication_Authentication",
  request: { userAttributes, validationData },
});

export const confirm = (
  clientMetadata?: Record<string, unknown>,
  userAttributes?: Record<string, string>,
  triggerSource = "PostConfirmation_ConfirmSignUp"
) => ({
  ...base,
  triggerSource,
  request: { ...(clientMetadata && { clientMetadata }), ...(userAttributes && { userAttributes }) },
});
