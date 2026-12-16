// Each scheduled job runs at its SCHEDULES time, and the daily brief describes it with the same time.
import { describe, expect, it } from "vitest";
import { ENVS, outDir } from "../scripts/synth-ci.mjs";
import { SCHEDULES, easternCron, timeLabel, utcCron } from "../lib/chatbot-api/functions/schedules";
import { resourcesIn } from "./variant-synth";

describe("schedule helpers", () => {
  it("labels and builds cron expressions from one time", () => {
    expect(timeLabel(SCHEDULES.searchIndexRebuild)).toBe("06:30 UTC");
    expect(timeLabel(SCHEDULES.notificationDigest)).toBe("14:00 Eastern");
    expect(utcCron(SCHEDULES.expiredGrantArchive).expressionString).toBe("cron(0 2 * * ? *)");
    expect(easternCron(SCHEDULES.notificationDigest)).toBe("cron(0 14 * * ? *)");
    expect(easternCron(SCHEDULES.processingQueueEmail, "MON-FRI")).toBe("cron(0 9 ? * MON-FRI *)");
  });

  it("refuses a time in the other zone", () => {
    expect(() => utcCron(SCHEDULES.notificationDigest)).toThrow(/UTC/);
    expect(() => easternCron(SCHEDULES.grantsGovScrape)).toThrow(/Eastern/);
  });
});

for (const env of Object.keys(ENVS) as (keyof typeof ENVS)[]) {
  describe(`${env} schedules`, () => {
    const all = resourcesIn(outDir(env));
    const expression = (idPrefix: string) =>
      Object.entries(all).find(([id]) => id.startsWith(idPrefix))?.[1].Properties.ScheduleExpression;

    it("run each job at its SCHEDULES time", () => {
      expect(expression("AutoArchiveExpiredNofosRule")).toBe(utcCron(SCHEDULES.expiredGrantArchive).expressionString);
      expect(expression("ChatbotAPISearchIndexNightlyRule")).toBe(utcCron(SCHEDULES.searchIndexRebuild).expressionString);
      expect(expression("CiteRequirementsNightlyRule")).toBe(utcCron(SCHEDULES.citeRequirements).expressionString);
      expect(expression("NotificationDigestDailySchedule")).toBe(easternCron(SCHEDULES.notificationDigest));
      expect(expression("NotificationDigestWeeklySchedule")).toBe(easternCron(SCHEDULES.notificationDigest, "MON"));
      const scrape = expression("AutomatedNofoScraperRule");
      if (scrape) expect(scrape).toBe(utcCron(SCHEDULES.grantsGovScrape).expressionString);
    });

    it("give the daily brief the same times", () => {
      const brief = JSON.stringify(Object.entries(all).find(([id]) => id.startsWith("DailyBriefComponents"))![1].Properties.Value);
      expect(brief).toContain(`nightly at ${timeLabel(SCHEDULES.searchIndexRebuild)}`);
      expect(brief).toContain(`runs daily at ${timeLabel(SCHEDULES.expiredGrantArchive)}`);
      expect(brief).toContain(`emails at ${timeLabel(SCHEDULES.notificationDigest)}`);
      if (expression("AutomatedNofoScraperRule")) expect(brief).toContain(`runs daily at ${timeLabel(SCHEDULES.grantsGovScrape)}`);
    });
  });
}
