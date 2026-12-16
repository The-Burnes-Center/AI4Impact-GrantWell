import * as events from "aws-cdk-lib/aws-events";

/** UTC runs are EventBridge rules; Eastern runs are Scheduler schedules, so DST doesn't move them. */
export interface DailyTime {
  readonly hour: number;
  readonly minute: number;
  readonly zone: "UTC" | "Eastern";
}

/** The scheduled jobs' times, spread so no two overlap. The daily brief's job list reads them too. */
export const SCHEDULES = {
  expiredGrantArchive: { hour: 2, minute: 0, zone: "UTC" },
  searchIndexRebuild: { hour: 6, minute: 30, zone: "UTC" },
  citeRequirements: { hour: 7, minute: 0, zone: "UTC" },
  grantsGovScrape: { hour: 9, minute: 0, zone: "UTC" },
  processingQueueEmail: { hour: 9, minute: 0, zone: "Eastern" },
  notificationDigest: { hour: 14, minute: 0, zone: "Eastern" },
} as const satisfies Record<string, DailyTime>;

const twoDigits = (n: number) => String(n).padStart(2, "0");

/** "06:30 UTC", "14:00 Eastern". */
export function timeLabel({ hour, minute, zone }: DailyTime): string {
  return `${twoDigits(hour)}:${twoDigits(minute)} ${zone}`;
}

export function utcCron(time: DailyTime): events.Schedule {
  if (time.zone !== "UTC") throw new Error(`utcCron needs a UTC time, got ${timeLabel(time)}`);
  return events.Schedule.cron({ minute: String(time.minute), hour: String(time.hour) });
}

/** A Scheduler cron expression for an Eastern time: every day, or on `weekDays` (e.g. "MON", "MON-FRI"). */
export function easternCron(time: DailyTime, weekDays?: string): string {
  if (time.zone !== "Eastern") throw new Error(`easternCron needs an Eastern time, got ${timeLabel(time)}`);
  return weekDays
    ? `cron(${time.minute} ${time.hour} ? * ${weekDays} *)`
    : `cron(${time.minute} ${time.hour} * * ? *)`;
}
