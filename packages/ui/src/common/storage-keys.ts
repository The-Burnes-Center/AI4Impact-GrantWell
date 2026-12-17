/**
 * Every browser storage key the app uses. A new key starts with "gw."; the older ones keep the
 * names users' browsers already hold, since renaming them would drop what was saved.
 */
export const STORAGE_KEYS = {
  theme: "grantwell-theme",
  recentlyViewed: "recentlyViewedNOFOs",
  featureRolloutAccess: "featureRolloutAccess",
  playgroundHelpSeen: "playgroundHelpSeen",
  checklistsHelpSeen: "checklistsHelpSeen",
  chatGrantPanel: "grantwell:chat-grant-panel",
  pendingSignupState: "grantwell.pendingSignupState",
  stateSiteNoticeDismissed: "gw-state-site-notice-dismissed",
  sessionEnded: "gw.sessionEnded",
} as const;

/** Keys kept per user or per application: the prefix, then the id. */
export const STORAGE_PREFIXES = {
  draftCache: "gw:draft",
  whatsNewSeen: "gw.whatsNewSeen.",
  mfaDeadlinePromptSeen: "gw.mfaDeadlinePromptSeen.",
  mfaPromptSnoozedUntil: "gw.mfaPromptSnoozedUntil.",
} as const;

/** Draft cache keys from before they were per application; only ever removed. */
export const LEGACY_DRAFT_CACHE_KEYS = ["projectBasics", "questionnaire", "sectionAnswers"] as const;
