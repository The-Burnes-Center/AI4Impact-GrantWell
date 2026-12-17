import { refusalMessage } from "./request";

/** A request refused because the user reached a daily limit; the message says which and when it resets. */
export class DailyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DailyLimitError";
  }
}

/** The DailyLimitError for an API response body that reports a daily limit, else null. */
export function dailyLimitError(status: number, body: unknown): DailyLimitError | null {
  const message = refusalMessage(status, body, 429, "DAILY_LIMIT_REACHED");
  return message ? new DailyLimitError(message) : null;
}
