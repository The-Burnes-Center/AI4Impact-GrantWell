# E2E journeys (dev)

Playwright drives the deployed dev site (`grantwell-burnes-staging`) as one dedicated test account. It runs after every dev deploy (the `e2e` job in `deploy-staging.yml`) and nightly at 09:00 UTC (`nightly-e2e.yml`, once it is on `main`), both through `e2e-dev.yml`. Prod is never tested.

| Spec | Journey |
|---|---|
| `tests/auth.setup.ts` | Sign in with email, password and TOTP; clear the account's leftovers; pick the run's grant |
| `tests/grant.spec.ts` | Search the grant, select it, read its four requirement tabs |
| `tests/chat.spec.ts` | Ask the assistant about the grant, check the answer and the Grant panel's Sources tab, reload |
| `tests/documents.spec.ts` | Upload a text file in My documents as a Budget, tick it in a new chat's Grant panel, wait for the check that it relates to the grant, ask about it, check its sources, untick it, see it unticked in a new application, delete it |
| `tests/draft.spec.ts` | Project basics, questionnaire answers and additional context → nothing ticked under supporting documents → generate → every section drafted or skipped with a note → review → export Word and PDF |
| `tests/search.spec.ts` | Plain-language AI search on the home page with Enter: results arrive, the Status filter stays as set |
| `tests/admin.spec.ts` | Open User Management, see the user list, find the test account by search (read-only) |
| `tests/smoke.spec.ts` | API only: every read-only route answers with its exact status as the admin, with 401 without a token, 404 for missing items, 403 on Developer-only routes and on another user's document keys |

AI output is checked by structure only: counts, lengths, headings, file types. Wording is never checked. The one value check is in the documents journey: the file holds an amount made up for that run, and the answer must contain its digits.

The search journey is skipped when AI search isn't enabled for the test account. On a fresh deploy the search index may still be building; the response then says `indexStatus: "building"`, and the journey passes with a note instead of requiring ranked results.

## Guard
Every spec imports `test` from `helpers/fixtures.ts`, which adds an automatic guard to each test, the login journey included. The guard collects these problems while the test and its hooks run, then fails the test once with the full list (also attached as `guard-problems.json`):
- any response with status 500 or above from the app's HTTP API (method, path, status, start of the body);
- an uncaught page error, unless its stack names only other origins;
- a chat WebSocket frame containing `<!ERROR!>`;
- when the test ends, a visible red notification or the "Something went wrong" error boundary.

4xx responses are allowed, and other origins (Cognito, Cloudflare, analytics) are ignored. Calls the suite makes from Node (cleanup, the smoke spec) aren't watched; the smoke spec checks their statuses itself.

The smoke spec never calls a route that writes, sends mail or starts work; the list is at the top of the file. Its only side effects are the ones every page load has: the grant summary read logs a view event, and the profile read stamps last-active.

## The grant
Each run picks a random grant that is active, federal, open for at least 7 more days, and has narrative sections. The login journey logs the pick. To re-run with the same grant, set `E2E_GRANT_NAME` (`E2E_NOFO_NAME`, the old name, still works).

## The test account
`e2e-dev@grantwell.invalid` is the Admin of Massachusetts (`custom:role` `["Admin"]`, `custom:state` `MA`), so the admin journey can open User Management with one state's reach. It is not a Developer or Moderator (the smoke spec expects 403 on Developer-only routes and on the site-wide processing metrics), and it has no digest subscription. `.invalid` is reserved (RFC 2606), so no email can reach anyone. The account has a completed profile and TOTP enrolled, and it persists across runs.

To create it, run:

```bash
read -rs TEMP_PASSWORD
aws cognito-idp admin-create-user --user-pool-id <dev pool> --username e2e-dev@grantwell.invalid \
  --user-attributes Name=email,Value=e2e-dev@grantwell.invalid Name=email_verified,Value=true \
  --message-action SUPPRESS --temporary-password "$TEMP_PASSWORD"
```

Then finish the setup in an ordinary browser on the dev site:
1. Sign in and set the permanent password.
2. Fill in the profile.
3. Turn on two-step verification from Profile, and keep the "Setup key".
4. Make it the Admin of Massachusetts:

   ```bash
   aws cognito-idp admin-update-user-attributes --user-pool-id <dev pool> --username e2e-dev@grantwell.invalid \
     --user-attributes '[{"Name":"custom:role","Value":"[\"Admin\"]"},{"Name":"custom:state","Value":"MA"}]'
   ```

## The Turnstile bypass
Turnstile runs on every password sign-in, and it refuses automated browsers. On dev only, the sign-in trigger skips the check when all of these hold:
- `E2E_BYPASS_PARAM` is set. CDK sets it only when the deployment's `InstanceConfig.e2e` is set, and validation refuses `e2e` on prod.
- The user's email is in `E2E_TEST_EMAILS` and ends in `@grantwell.invalid`.
- The token equals the SecureString `/grantwell-generic-dev/e2e/turnstile-bypass`.

Create that parameter out of band:

```bash
aws ssm put-parameter --name /grantwell-generic-dev/e2e/turnstile-bypass --type SecureString \
  --value "$(openssl rand -hex 32)"
```

Sign-up keeps the real check. `packages/core/test/e2e-bypass.test.ts` fails if the prod template names the parameter or gives any function an `E2E_` variable. In the browser, the suite replaces Cloudflare's `api.js` with a stub that hands the form the token.

## Secrets and AWS
| Where | Name | What |
|---|---|---|
| GitHub secret | `E2E_USER_PASSWORD` | The account's password |
| GitHub secret | `E2E_TOTP_SECRET` | The TOTP setup key; codes are computed with `otplib` |
| GitHub secret | `E2E_ROLE_ARN` | `GrantWell-Dev-E2E`: OIDC for `staging` and `main`, `ssm:GetParameter` on the bypass parameter only |

The suite reads the site URL from Generic's dev config (override with `E2E_SITE_URL`). It reads the user pool, app client and API endpoint from the site's `/aws-exports.json`.

## Traces
A failed run leaves only its job log; to debug, run the suite locally, where failures keep a trace and video (`npm run report`).

Local recordings still hold the session, so don't share them:
- The login journey is never traced; it records only a screenshot and video, where the password field is masked.
- Every run ends with a Cognito `GlobalSignOut`, so any refresh token in a trace is already revoked.
- ID tokens expire after 15 minutes.

The saved session in `e2e/.auth/` is deleted when the run ends.

## Cleanup
The suite deletes only through the app's own APIs, as the test user. The handlers scope every call to the caller's `sub`, and the suite first checks that the token's email is the test address.
- **Start of each run:** delete every session and draft the account holds, every `e2e-` file in its My documents, and clear its recently viewed list.
- **Chat:** delete the session after the reply has finished saving.
- **Draft:** wait for the generation job to end, delete the draft, then delete it again 10 s later. The pipeline and the version writer can write after the first delete.
- **Documents:** the journey deletes its file in My documents, which also deletes its type and relevance rows; if it fails first, cleanup deletes it through the API, along with its chat and application.

Some data stays:
- each run's uploaded file (a few hundred bytes) as a noncurrent version, because the user-documents bucket is versioned with no expiry;
- a chat whose documents were ticked but which never got a message, if a run crashes in between: it has no timestamp, so the start-of-run sweep can't list it;
- analytics events (400 days), including the search journey's search;
- draft-job rows (1 h / 24 h);
- export PDFs (1 day).

## Running locally
```bash
cd e2e
npm ci
npx playwright install chromium
# AWS credentials for the dev account (to read the bypass parameter), plus:
export E2E_USER_PASSWORD=... E2E_TOTP_SECRET=...
npx playwright test
npx playwright show-report
```

A retried login waits for the next TOTP window, because Cognito refuses a code it has already accepted.
