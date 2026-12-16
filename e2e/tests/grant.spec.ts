/** Journey 2: find the run's grant and read its key requirements (stored pipeline output). */
import { expect, test } from "../helpers/fixtures";
import { clearRecentlyViewed, nofoSummary, type NofoSummary } from "../helpers/api";
import { selectGrant } from "../helpers/app";
import { runInfo } from "../helpers/config";

const TABS: [string, keyof NofoSummary][] = [
  ["Eligibility", "EligibilityCriteria"],
  ["Required documents", "RequiredDocuments"],
  ["Narrative sections", "ProjectNarrativeSections"],
  ["Key deadlines", "KeyDeadlines"],
];

test.afterEach(async () => {
  await clearRecentlyViewed();
});

test("shows the grant's requirements in four tabs, one entry per summary item", async ({ page }) => {
  const { grantName } = runInfo();
  const summary = await nofoSummary(grantName);

  const actions = await selectGrant(page, grantName);
  await actions.getByRole("button", { name: "Requirements", exact: true }).click();
  await expect(page).toHaveURL(/\/requirements\//);

  const tablist = page.getByRole("tablist", { name: "Grant requirements" });
  await expect(tablist.getByRole("tab")).toHaveText(TABS.map(([label]) => new RegExp(`${label}$`)));

  for (const [label, field] of TABS) {
    await tablist.getByRole("tab", { name: label }).click();
    const items = page.getByRole("tabpanel", { name: label }).locator(".checklist-tabs__markdown > .custom-markdown > ul > li");
    await expect(items, `${label} entries`).toHaveCount((summary[field] ?? []).length);
    for (const text of await items.allInnerTexts()) expect(text.trim(), `${label} entry`).not.toBe("");
  }
});
