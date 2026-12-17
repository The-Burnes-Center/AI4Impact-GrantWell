import { expect, type Locator, type Page } from "@playwright/test";
import { selectGrant } from "./app";

const REPLY_TIMEOUT_MS = 180_000;

/** Every assistant turn in the transcript, the fixed greeting ("Answer 1") included. */
export const answers = (page: Page) =>
  page.getByRole("group", { name: "Chat transcript" }).getByRole("article", { name: /^Answer \d+$/ });

/** The Grant panel beside the chat; it shows at the suite's desktop viewport. */
export const grantPanel = (page: Page) => page.getByRole("complementary", { name: "Grant panel" });

export const panelTab = (panel: Locator, name: string | RegExp) =>
  panel.getByRole("tablist", { name: "Grant panel" }).getByRole("tab", { name });

/** The source cards in the panel's Sources tab, one per citation (or per source when there are none). */
export const sourceCards = (panel: Locator) => panel.getByRole("tabpanel", { name: /^Sources/ }).getByRole("region");

/** From /home: opens a new chat for the grant and returns its session id once the greeting shows. */
export async function openChat(page: Page, grantName: string): Promise<string> {
  const actions = await selectGrant(page, grantName);
  await actions.getByRole("button", { name: "Chat with AI", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Chat: (?!Loading…)/);
  // The UI's fixed greeting, not model output: it only shows the page is ready.
  await expect(answers(page)).toHaveCount(1);
  await expect(grantPanel(page)).toBeVisible();
  return new URL(page.url()).pathname.split("/").pop()!;
}

const stopButton = (page: Page) => page.getByRole("button", { name: "Stop generating response" });

/** Sends a question and waits for the reply to finish streaming. */
export async function ask(page: Page, question: string): Promise<void> {
  const before = await answers(page).count();
  await page.locator("#chat-input").fill(question);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(answers(page)).toHaveCount(before + 1);
  await expect(stopButton(page)).toBeHidden({ timeout: REPLY_TIMEOUT_MS });
}

/**
 * For teardown: the handler saves the session after the stream and before it closes the socket,
 * so deleting the chat earlier would let that save re-create it.
 */
export async function waitForReplySaved(page: Page): Promise<void> {
  await stopButton(page).waitFor({ state: "hidden", timeout: REPLY_TIMEOUT_MS }).catch(() => {});
}
