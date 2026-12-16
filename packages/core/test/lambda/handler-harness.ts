import { vi } from "vitest";

export const BASE_ENV = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "example",
  SUPPORTED_STATES: JSON.stringify([{ code: "MA", name: "Massachusetts" }, { code: "NY", name: "New York" }]),
};

export function stubEnv(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
}

/** A fresh copy of functions/<group>/<name>/index.mjs's handler, loaded under exactly `env`. */
export async function loadHandler(path: string, env: Record<string, string>) {
  vi.unstubAllEnvs();
  stubEnv(env);
  vi.resetModules();
  // Vite resolves a variable import one path segment per variable.
  const [group, name] = path.split("/");
  return (await import(`../../lib/chatbot-api/functions/${group}/${name}/index.mjs`)).handler;
}

/** Cognito claims for these roles (none when null) in this state (none when ""). */
export const claims = (roles: string[] | null, state = ""): Record<string, string> => ({
  ...(roles ? { "custom:role": JSON.stringify(roles) } : {}),
  ...(state ? { "custom:state": state } : {}),
});

export const post = (eventClaims: Record<string, string>, body: Record<string, unknown>, path = "/") => ({
  rawPath: path,
  requestContext: { http: { method: "POST", path }, authorizer: { jwt: { claims: eventClaims } } },
  body: JSON.stringify(body),
});

export const noSuchKey = () => Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
export const notFound = () => Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
