import type { FetchMFAPreferenceOutput } from "aws-amplify/auth";

export const isTotpEnrolled = (pref: FetchMFAPreferenceOutput): boolean =>
  !!pref.enabled?.includes("TOTP") || pref.preferred === "TOTP";
