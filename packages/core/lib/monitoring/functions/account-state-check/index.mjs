/**
 * Daily check that every account follows accountStateProblem (grantwell-shared), the same rule the
 * users API enforces: it catches edits made in the AWS console and states dropped from the config.
 * Accounts that haven't confirmed their email are skipped: sign-up saves the state at confirmation.
 */
import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { accountStateProblem, viewerRoles } from "grantwell-shared";

/** Pinned in LOG_MARKERS.accountStateBroken: rewording it disarms the alarm. */
export const FAILURE_MARKER = "Account state check failed for";

const cognito = new CognitoIdentityProviderClient({});

export async function handler() {
  let checked = 0;
  let broken = 0;
  let paginationToken;
  do {
    const page = await cognito.send(
      new ListUsersCommand({ UserPoolId: process.env.USER_POOL_ID, PaginationToken: paginationToken })
    );
    for (const user of page.Users ?? []) {
      if (user.UserStatus === "UNCONFIRMED") continue;
      checked++;
      const attrs = Object.fromEntries((user.Attributes ?? []).map((a) => [a.Name, a.Value]));
      const problem = accountStateProblem(viewerRoles(attrs["custom:role"]), attrs["custom:state"]);
      if (problem) {
        broken++;
        console.error(`${FAILURE_MARKER} ${attrs.sub ?? user.Username}: ${problem}`);
      }
    }
    paginationToken = page.PaginationToken;
  } while (paginationToken);
  console.log(JSON.stringify({ checked, broken }));
  return { checked, broken };
}
