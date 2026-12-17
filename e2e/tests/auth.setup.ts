/**
 * Journey 1, and the session every other spec reuses: one login per run, because Cognito refuses
 * a TOTP code it has already accepted. This project runs untraced (see playwright.config.ts).
 */
import { expect, test as setup } from "../helpers/fixtures";
import {
  clearRecentlyViewed,
  deleteDocument,
  deleteDraft,
  deleteSession,
  listDocuments,
  listDraftIds,
  listGrants,
  listSessionIds,
  nofoSummary,
} from "../helpers/api";
import { signIn } from "../helpers/app";
import { AUTH_FILE, E2E_DOCUMENT_PREFIX, writeRunInfo } from "../helpers/config";

setup.describe.configure({ mode: "serial" });

setup("signs in with email, password and TOTP past the dev Turnstile bypass", async ({ page }, testInfo) => {
  await signIn(page, testInfo.retry > 0);
  // First-visit help modals hide the page behind them.
  await page.evaluate(() => {
    localStorage.setItem("playgroundHelpSeen", "true");
    localStorage.setItem("checklistsHelpSeen", "true");
  });
  await page.context().storageState({ path: AUTH_FILE });
});

setup("clears the test account's leftovers and picks a grant", async () => {
  // Earlier runs that crashed can leave sessions and drafts behind; the account is the suite's alone.
  for (const id of await listSessionIds()) await deleteSession(id);
  for (const id of await listDraftIds()) await deleteDraft(id);
  const leftover = async () =>
    (await listDocuments()).filter((d) => d.folder === "documents" && d.name.startsWith(E2E_DOCUMENT_PREFIX));
  for (const doc of await leftover()) await deleteDocument(doc.key);
  await clearRecentlyViewed();
  expect(await listSessionIds()).toEqual([]);
  expect(await listDraftIds()).toEqual([]);
  expect(await leftover()).toEqual([]);

  const cutoff = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  const eligible = (await listGrants()).filter(
    (n) =>
      n.status === "active" &&
      !n.processing_status &&
      n.scope === "federal" &&
      (!n.expiration_date || n.expiration_date >= cutoff)
  );
  // E2E_NOFO_NAME is the old name; CI secrets may still set it.
  const forced = process.env.E2E_GRANT_NAME || process.env.E2E_NOFO_NAME;
  if (forced && !eligible.some((n) => n.name === forced)) {
    throw new Error(`E2E_GRANT_NAME "${forced}" isn't an active federal grant open past ${cutoff}.`);
  }
  const order = forced ? [forced] : eligible.map((n) => n.name).sort(() => Math.random() - 0.5);

  for (const grantName of order) {
    const sections = (await nofoSummary(grantName)).ProjectNarrativeSections ?? [];
    if (sections.length === 0) continue;
    writeRunInfo({ grantName, narrativeSections: sections.map((s) => s.item) });
    console.log(`[e2e] Grant: "${grantName}" (${sections.length} narrative sections; ${eligible.length} eligible)`);
    return;
  }
  throw new Error(`None of the ${eligible.length} eligible grants has narrative sections.`);
});
