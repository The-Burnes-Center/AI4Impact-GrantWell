import { describe, expect, it } from "vitest";
import { STORAGE_KEYS, STORAGE_PREFIXES } from "./storage-keys";

// Names users' browsers already hold; renaming one would lose what was saved under it.
const KEPT_NAMES = new Set([
  "grantwell-theme",
  "recentlyViewedNOFOs",
  "featureRolloutAccess",
  "playgroundHelpSeen",
  "checklistsHelpSeen",
  "grantwell:chat-grant-panel",
  "grantwell.pendingSignupState",
  "gw-state-site-notice-dismissed",
  "gw:draft",
]);

describe("storage keys", () => {
  it("starts every new key with gw.", () => {
    for (const key of [...Object.values(STORAGE_KEYS), ...Object.values(STORAGE_PREFIXES)]) {
      if (!KEPT_NAMES.has(key)) expect(key, key).toMatch(/^gw\./);
    }
  });

  it("uses each key once", () => {
    const all = [...Object.values(STORAGE_KEYS), ...Object.values(STORAGE_PREFIXES)];
    expect(new Set(all).size).toBe(all.length);
  });
});
