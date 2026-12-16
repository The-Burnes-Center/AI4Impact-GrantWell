import { fetchAuthSession } from 'aws-amplify/auth'
import { endSession } from './session-ended'
import { DateTime } from "luxon";

export class Utils {
  static delay(delay: number) {
    return new Promise((resolve) => {
      setTimeout(resolve, delay);
    });
  }

  static async authenticate(): Promise<string> {
    try {
      const session = await fetchAuthSession()
      const token = session.tokens?.idToken?.toString()
      if (!token) {
        throw new Error('No id token on the current session')
      }
      return token
    } catch (error) {
      console.error('Error getting current user session:', error);
      void endSession();
      throw new Error('Authentication failed');
    }
  }

  static getCurrentTimestamp(): string {
    return new Date().toISOString();
  }

  static formatTimestamp(timestamp: string): string {
    // Chat headers store Python's str(datetime.now()) on Lambda: UTC with a space and no offset.
    return DateTime.fromISO(timestamp.replace(" ", "T"), { zone: "utc" })
      .setZone("America/New_York")
      .toLocaleString(DateTime.DATETIME_SHORT);
  }

  /**
   * Format expiration date for display using the user's browser locale/timezone.
   * Supports both formats:
   * - "YYYY-MM-DD" (new format)
   * - ISO date string (old format, e.g., "2026-03-13T23:59:59Z")
   * @param dateString Date string in YYYY-MM-DD or ISO format (or null)
   * @returns Formatted date string in user's locale, or null
   */
  static formatExpirationDate(dateString: string | null | undefined): string | null {
    if (!dateString) return null;

    const formatOpts: Intl.DateTimeFormatOptions = {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "America/New_York",
    };

    // YYYY-MM-DD: construct as UTC midday to avoid date boundary issues
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
      const date = new Date(dateString + "T12:00:00Z");
      return date.toLocaleDateString("en-US", formatOpts);
    }

    // ISO string: display in EST
    const date = new Date(dateString);
    if (isNaN(date.getTime())) {
      console.warn(`Invalid date format: ${dateString}`);
      return null;
    }
    return date.toLocaleDateString("en-US", formatOpts);
  }
}
