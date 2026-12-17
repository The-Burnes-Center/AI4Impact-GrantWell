import { refusalMessage } from "./request";

/** A request refused because the grant is held for an admin's review; the message says so. */
export class GrantInReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrantInReviewError";
  }
}

/** The GrantInReviewError for an API response body that reports a grant in review, else null. */
export function grantInReviewError(status: number, body: unknown): GrantInReviewError | null {
  const message = refusalMessage(status, body, 409, "GRANT_IN_REVIEW");
  return message ? new GrantInReviewError(message) : null;
}
