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
}
