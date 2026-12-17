/** Journey 3: ask the assistant about the run's grant. The answer is checked by structure only. */
import { expect, test } from "../helpers/fixtures";
import { clearRecentlyViewed, deleteSession } from "../helpers/api";
import { answers, ask, grantPanel, openChat, panelTab, sourceCards, waitForReplySaved } from "../helpers/chat";
import { runInfo } from "../helpers/config";

const QUESTION = "Who is eligible to apply for this grant, and what are the main application requirements?";

let sessionId: string | undefined;

test.afterEach(async ({ page }) => {
  await waitForReplySaved(page);
  if (sessionId) await deleteSession(sessionId);
  await clearRecentlyViewed();
});

test("answers a question about the grant, with sources, and keeps it after a reload", async ({ page }) => {
  test.setTimeout(6 * 60_000);
  const { grantName } = runInfo();

  sessionId = await openChat(page, grantName);

  await ask(page, QUESTION);
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /^Assistant replied$/ })).toHaveCount(1);
  await expect(page.getByText("<!ERROR!>")).toHaveCount(0);
  await expect(page.getByText(/The assistant took too long to answer/)).toHaveCount(0);

  const answer = page.getByRole("article", { name: "Answer 2" });
  expect((await answer.innerText()).trim().length, "answer length").toBeGreaterThanOrEqual(40);

  const panel = grantPanel(page);
  const sources = panelTab(panel, /^Sources, \d+$/);
  await expect(sources).not.toHaveAccessibleName("Sources, 0");
  await sources.click();
  await expect(sourceCards(panel).first()).toBeVisible();
  const count = await sourceCards(panel).count();
  await expect(sources).toHaveAccessibleName(`Sources, ${count}`);
  expect(count, "number of sources").toBeGreaterThanOrEqual(1);

  // Saved: after a reload the exchange comes back from the session store.
  await page.reload();
  const transcript = page.getByRole("group", { name: "Chat transcript" });
  await expect(transcript).toContainText(`You said: ${QUESTION}`);
  const reloaded = transcript.getByRole("article", { name: "Answer 2" });
  await expect(reloaded).toBeVisible();
  expect((await reloaded.innerText()).trim().length).toBeGreaterThanOrEqual(40);
  await expect(panelTab(grantPanel(page), /^Sources, \d+$/)).toHaveAccessibleName(`Sources, ${count}`);
});
