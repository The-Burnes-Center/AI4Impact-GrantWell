import {
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { BatchGetItemCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { deleteUserData } from "./user-data.mjs";

const cognitoClient = new CognitoIdentityProviderClient({
  region: process.env.AWS_REGION || "us-east-1",
});
const dynamoClient = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });

const USER_POOL_ID = process.env.USER_POOL_ID;
const ANALYTICS_TABLE_NAME = process.env.ANALYTICS_TABLE_NAME;
// The deployment asks a Region question; each listed user then carries the region from their profile row.
const REGIONS_ENABLED = process.env.REGIONS_ENABLED === "true";
// The structured profile step is on; each listed user carries their applicant type, organization and locations.
const PROFILE_FORM_ENABLED = process.env.PROFILE_FORM_ENABLED === "true";
const ALLOWED_ROLE_PRESETS = new Map([
  ["user", ["User"]],
  ["admin", ["Admin"]],
  ["moderator", ["Moderator"]],
  ["developer", ["Developer"]],
]);

// Who only a developer may create, change or delete.
function isDeveloperManaged(roles) {
  return hasRole(roles, "Developer") || hasRole(roles, "Moderator");
}

// An Admin's authority is one state. With none (or an unknown one) on a multi-state deployment
// it would have no authority at all, so no write may leave an Admin like that.
function isStatelessAdmin(roles, state) {
  return !SINGLE_STATE && hasRole(roles, "Admin") && !hasRole(roles, "Moderator") && !hasRole(roles, "Developer") && !state;
}

// SUPPORTED_STATES is serialized as [{code,name},...]; extract the codes.
const SUPPORTED_STATE_CODES = new Set(
  JSON.parse(process.env.SUPPORTED_STATES || "[]").map((s) =>
    typeof s === "string" ? s : s.code
  )
);

// A single-state deployment: every user belongs to this state, and there is no Moderator.
const SINGLE_STATE = String(process.env.SINGLE_STATE || "").toUpperCase();

// ListUsers returns users in no defined order, can't filter by custom attributes and can't match
// substrings, so the list is built from every page, then filtered and sorted in memory.
// Bound the scan so it ends before the 30 s Lambda and API Gateway timeouts.
const MAX_LIST_PAGES = 50;
const SCAN_TIME_RESERVE_MS = 8000;

// Same check as stateCodeOf in grantwell-shared, which this function doesn't attach.
function normalizeStoredStateCode(raw) {
  const code = String(raw || "").trim().toUpperCase();
  return SUPPORTED_STATE_CODES.has(code) ? code : "";
}

const STATELESS_ADMIN_MESSAGE = "Choose a state for an admin.";
const UNCONFIRMED_MESSAGE =
  "This person hasn't confirmed their email yet. You can change their role or state once they have.";
const ROLE_PRESET_MESSAGE = "rolePreset must be one of: user, admin, moderator, developer";
const NO_MODERATOR_MESSAGE = "Moderator isn't available on a single-state deployment";
const MODERATOR_STATE_MESSAGE = "Moderators cannot be scoped to a state";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token",
  "Access-Control-Allow-Methods": "OPTIONS,GET,POST,PATCH,DELETE",
  "Content-Type": "application/json",
};

export const handler = async (event, context) => {
  try {
    if (event.requestContext?.http?.method === "OPTIONS") {
      return respond(200, {});
    }

    if (!USER_POOL_ID) {
      return respond(500, { message: "User management is not configured" });
    }

    const actor = getActorContext(event);
    const scope = requireUserManager(actor);

    const method = event.requestContext?.http?.method || "GET";

    if (method === "GET") {
      return await handleList(scope, event, context);
    }
    if (method === "POST" && event.routeKey?.endsWith("/mfa-reset")) {
      return await handleMfaReset(scope, actor, event);
    }
    if (method === "POST") {
      return await handleCreate(scope, parseBody(event.body));
    }
    if (method === "PATCH") {
      return await handleUpdate(scope, actor, event, context);
    }
    if (method === "DELETE") {
      return await handleDelete(scope, actor, event, context);
    }

    return respond(405, { message: "Method not allowed" });
  } catch (error) {
    console.error("User management error:", error);
    return respond(error?.statusCode || 500, {
      message: error?.message || "User management request failed",
    });
  }
};

// The whole (capped) list in one response: Cognito pages can't be sorted across, so the client pages it.
async function handleList(scope, event, context) {
  const query = normalizeSearchQuery(event.queryStringParameters?.query);
  const { users, truncated } = await scanUsers(
    (user) => (scope.kind !== "stateAdmin" || (SINGLE_STATE || user.state) === scope.state) && matchesSearchQuery(user, query),
    context
  );
  return respond(200, { users, nextPaginationToken: null, pageSize: users.length, truncated });
}

async function handleCreate(scope, body) {
  const email = String(body.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return respond(400, { message: "A valid email address is required" });
  }

  const rolePreset = String(body.rolePreset ?? "user").trim().toLowerCase();
  const roles = ALLOWED_ROLE_PRESETS.get(rolePreset);
  if (!roles) {
    return respond(400, { message: ROLE_PRESET_MESSAGE });
  }
  if (SINGLE_STATE && rolePreset === "moderator") {
    return respond(400, { message: NO_MODERATOR_MESSAGE });
  }
  requireRoleAssignmentPermission(scope, rolePreset);

  const stateCode = resolveCreateState(scope, body.state);
  if (rolePreset === "moderator" && stateCode) {
    return respond(400, { message: MODERATOR_STATE_MESSAGE });
  }
  if (isStatelessAdmin(roles, stateCode)) {
    return respond(400, { message: STATELESS_ADMIN_MESSAGE });
  }

  const userAttributes = [
    { Name: "email", Value: email },
    { Name: "email_verified", Value: "true" },
    { Name: "custom:role", Value: JSON.stringify(roles) },
  ];
  if (stateCode) {
    userAttributes.push({ Name: "custom:state", Value: stateCode });
  }

  try {
    const response = await cognitoClient.send(
      new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: email,
        UserAttributes: userAttributes,
        DesiredDeliveryMediums: ["EMAIL"],
      })
    );

    return respond(201, {
      username: response.User?.Username || email,
      email,
      roles,
      state: stateCode,
    });
  } catch (error) {
    if (error?.name === "UsernameExistsException") {
      return respond(409, { message: "A user with this email already exists" });
    }
    throw error;
  }
}

async function handleUpdate(scope, actor, event, context) {
  const username = decodeURIComponent(event.pathParameters?.username || "").trim();
  if (!username) {
    return respond(400, { message: "Username is required" });
  }

  const body = parseBody(event.body);
  const hasRolePreset = Object.prototype.hasOwnProperty.call(body, "rolePreset");
  const hasState = Object.prototype.hasOwnProperty.call(body, "state");
  if (!hasRolePreset && !hasState) {
    return respond(400, { message: "Request must include rolePreset and/or state" });
  }

  const target = await getTargetUser(username);
  if (!target) {
    return respond(404, { message: "User not found" });
  }
  // Changing your own role or state is never allowed: an admin could move into another state.
  if (isSelf(actor, target)) {
    return respond(403, {
      message: "You cannot change your own role or state. Ask another administrator.",
    });
  }
  assertCanManageTarget(scope, target);
  // Confirming sign-up sets the state the client asks for, so a role given before then could be
  // carried into another state.
  if (target.status === "UNCONFIRMED") {
    return respond(409, { message: UNCONFIRMED_MESSAGE });
  }

  const userAttributes = [];
  let nextRoles;
  let nextState;

  if (hasRolePreset) {
    const rolePreset = String(body.rolePreset || "").trim().toLowerCase();
    nextRoles = ALLOWED_ROLE_PRESETS.get(rolePreset);
    if (!nextRoles) {
      return respond(400, { message: ROLE_PRESET_MESSAGE });
    }
    if (SINGLE_STATE && rolePreset === "moderator") {
      return respond(400, { message: NO_MODERATOR_MESSAGE });
    }
    requireRoleAssignmentPermission(scope, rolePreset);
    userAttributes.push({ Name: "custom:role", Value: JSON.stringify(nextRoles) });
  }

  if (SINGLE_STATE) {
    if (hasState && String(body.state == null ? "" : body.state).trim().toUpperCase() !== SINGLE_STATE) {
      return respond(400, { message: `Every user on this deployment belongs to ${SINGLE_STATE}` });
    }
    if (target.state !== SINGLE_STATE || hasState) {
      nextState = SINGLE_STATE;
      userAttributes.push({ Name: "custom:state", Value: SINGLE_STATE });
    }
  }

  if (hasState && !SINGLE_STATE) {
    const requested = String(body.state == null ? "" : body.state).trim().toUpperCase();
    if (requested && !SUPPORTED_STATE_CODES.has(requested)) {
      return respond(400, { message: "state must be a supported state code or empty" });
    }
    if (scope.kind === "stateAdmin" && requested !== scope.state) {
      return respond(403, { message: "State admins cannot change a user's state" });
    }
    nextState = requested;
    userAttributes.push({ Name: "custom:state", Value: nextState });
  }

  // A state admin's writes always pin the user to their own state, even on a role-only change.
  if (scope.kind === "stateAdmin" && nextState === undefined) {
    nextState = scope.state;
    userAttributes.push({ Name: "custom:state", Value: nextState });
  }

  // A moderator has no state; a leftover one would only mislead.
  if (nextRoles?.includes("Moderator") && nextState) {
    return respond(400, { message: MODERATOR_STATE_MESSAGE });
  }
  if (nextRoles?.includes("Moderator") && nextState === undefined && target.state) {
    nextState = "";
    userAttributes.push({ Name: "custom:state", Value: "" });
  }

  const finalRoles = nextRoles ?? target.roles;
  const finalState = nextState ?? target.state;
  if (isStatelessAdmin(finalRoles, finalState)) {
    return respond(400, { message: STATELESS_ADMIN_MESSAGE });
  }

  await assertNotLastPrivilegedUser(target, finalRoles, context);

  await cognitoClient.send(
    new AdminUpdateUserAttributesCommand({
      UserPoolId: USER_POOL_ID,
      Username: username,
      UserAttributes: userAttributes,
    })
  );

  return respond(200, {
    username,
    ...(nextRoles ? { roles: nextRoles } : {}),
    ...(nextState !== undefined ? { state: nextState } : {}),
  });
}

async function handleDelete(scope, actor, event, context) {
  const username = decodeURIComponent(event.pathParameters?.username || "").trim();
  if (!username) {
    return respond(400, { message: "Username is required" });
  }
  const target = await getTargetUser(username);
  if (!target) {
    return respond(404, { message: "User not found" });
  }
  if (isSelf(actor, target)) {
    return respond(403, { message: "You cannot delete your own account" });
  }
  assertCanManageTarget(scope, target);
  await assertNotLastPrivilegedUser(target, [], context);

  // Data first: once the account is gone, its sub can no longer be looked up for a retry.
  const removed = await deleteUserData({ sub: target.sub, username: target.username });

  await cognitoClient.send(
    new AdminDeleteUserCommand({
      UserPoolId: USER_POOL_ID,
      Username: target.username,
    })
  );

  return respond(200, { username, deleted: true, removed });
}

// AdminSetUserMFAPreference alone leaves the authenticator registered, and a pool that
// requires MFA would keep asking for its codes; deleting it makes the next sign-in enroll anew.
async function handleMfaReset(scope, actor, event) {
  const username = decodeURIComponent(event.pathParameters?.username || "").trim();
  if (!username) {
    return respond(400, { message: "Username is required" });
  }
  const target = await getTargetUser(username);
  if (!target) {
    return respond(404, { message: "User not found" });
  }
  if (isSelf(actor, target)) {
    return respond(403, {
      message: "You cannot reset your own two-step verification. Ask another administrator.",
    });
  }
  assertCanManageTarget(scope, target);

  // The runtime's bundled SDK has no AdminDeleteSoftwareToken (a static import of it failed
  // init for every route), so it comes from a pinned bundle, loaded only on this route.
  const { AdminDeleteSoftwareTokenCommand, CognitoIdentityProviderClient: ResetClient } =
    await import("./vendor/cognito-client.mjs");
  await new ResetClient({ region: process.env.AWS_REGION || "us-east-1" }).send(
    new AdminDeleteSoftwareTokenCommand({ UserPoolId: USER_POOL_ID, Username: username })
  );
  await cognitoClient.send(
    new AdminUserGlobalSignOutCommand({ UserPoolId: USER_POOL_ID, Username: username })
  );

  return respond(200, { username, mfaReset: true });
}

function parseBody(body) {
  if (!body) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch {
    return {};
  }
}

function parseRoles(rawRoles) {
  if (Array.isArray(rawRoles)) {
    return rawRoles.filter((role) => typeof role === "string");
  }

  if (typeof rawRoles !== "string" || rawRoles.trim().length === 0) {
    return [];
  }

  try {
    const parsed = JSON.parse(rawRoles);
    return Array.isArray(parsed)
      ? parsed.filter((role) => typeof role === "string")
      : [];
  } catch {
    return [rawRoles];
  }
}

function getActorContext(event) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims || {};
  return {
    username: String(claims["cognito:username"] || "").trim(),
    sub: String(claims.sub || "").trim(),
    roles: parseRoles(claims["custom:role"]),
    state: normalizeStoredStateCode(claims["custom:state"]),
  };
}

// Developer wins over a state claim; an Admin is scoped to their state and has no authority without one.
function getActorScope(actor) {
  if (hasRole(actor.roles, "Developer")) {
    return { kind: "developer", state: "" };
  }
  if (hasRole(actor.roles, "Moderator")) {
    return { kind: "moderator", state: "" };
  }
  if (hasRole(actor.roles, "Admin")) {
    const state = SINGLE_STATE || actor.state;
    if (state) return { kind: "stateAdmin", state };
  }
  return { kind: "none", state: "" };
}

function requireUserManager(actor) {
  const scope = getActorScope(actor);
  if (scope.kind === "none") {
    const error = new Error("User is not authorized to manage users");
    error.statusCode = 403;
    throw error;
  }
  return scope;
}

function hasRole(roles, requiredRole) {
  return new Set(roles).has(requiredRole);
}

// By the looked-up account, so an email alias in the path still names the caller.
function isSelf(actor, target) {
  if (actor.sub && actor.sub === target.sub) return true;
  return Boolean(actor.username) && actor.username === target.username;
}

function assertCanManageTarget(scope, target) {
  if (scope.kind === "developer") {
    return;
  }

  // Only a developer may manage another developer or a moderator.
  if (hasRole(target.roles, "Developer")) {
    const error = new Error("Only developers can manage developer accounts");
    error.statusCode = 403;
    throw error;
  }
  if (isDeveloperManaged(target.roles)) {
    const error = new Error("Only developers can manage moderator accounts");
    error.statusCode = 403;
    throw error;
  }

  if (scope.kind === "stateAdmin" && (SINGLE_STATE || target.state) !== scope.state) {
    const error = new Error("You can only manage users in your state");
    error.statusCode = 403;
    throw error;
  }
}

function requireRoleAssignmentPermission(scope, rolePreset) {
  if (rolePreset === "developer" && scope.kind !== "developer") {
    const error = new Error("Only developers can assign developer access");
    error.statusCode = 403;
    throw error;
  }
  // A moderator has authority over every state, so only a developer may grant it.
  if (rolePreset === "moderator" && scope.kind !== "developer") {
    const error = new Error("Only developers can assign moderator access");
    error.statusCode = 403;
    throw error;
  }
}

// Guards against locking the org out by removing its last developer or last moderator.
// nextRoles describes the account after the change; [] for a delete.
async function assertNotLastPrivilegedUser(target, nextRoles, context) {
  const losesDeveloper = hasRole(target.roles, "Developer") && !hasRole(nextRoles, "Developer");
  const losesModerator = hasRole(target.roles, "Moderator") && !hasRole(nextRoles, "Moderator");

  if (!losesDeveloper && !losesModerator) {
    return;
  }

  const { developers, moderators } = await countPrivilegedUsers(context);

  if (losesDeveloper && developers <= 1) {
    const error = new Error("Cannot remove the last developer");
    error.statusCode = 409;
    throw error;
  }
  if (losesModerator && moderators <= 1) {
    const error = new Error("Cannot remove the last moderator");
    error.statusCode = 409;
    throw error;
  }
}

// Reads every page, with no page cap. If time runs out first the count could be short, so the
// change is refused rather than risk removing the last one.
async function countPrivilegedUsers(context) {
  let developers = 0;
  let moderators = 0;
  let paginationToken;

  do {
    if (outOfTime(context)) {
      const error = new Error(
        "Couldn't check that another developer or moderator remains. Try again."
      );
      error.statusCode = 503;
      throw error;
    }
    const response = await cognitoClient.send(
      new ListUsersCommand({
        UserPoolId: USER_POOL_ID,
        Limit: 60,
        ...(paginationToken ? { PaginationToken: paginationToken } : {}),
      })
    );
    for (const user of response.Users || []) {
      const mapped = mapCognitoUser(user);
      if (hasRole(mapped.roles, "Developer")) {
        developers += 1;
      } else if (hasRole(mapped.roles, "Moderator")) {
        moderators += 1;
      }
    }
    paginationToken = response.PaginationToken;
  } while (paginationToken);

  return { developers, moderators };
}

function outOfTime(context) {
  return (
    typeof context?.getRemainingTimeInMillis === "function" &&
    context.getRemainingTimeInMillis() < SCAN_TIME_RESERVE_MS
  );
}

function resolveCreateState(scope, rawState) {
  if (SINGLE_STATE) return SINGLE_STATE;
  if (scope.kind === "stateAdmin") {
    return scope.state;
  }

  const next = String(rawState == null ? "" : rawState).trim().toUpperCase();
  if (next && !SUPPORTED_STATE_CODES.has(next)) {
    const error = new Error("state must be a supported state code or empty");
    error.statusCode = 400;
    throw error;
  }
  return next;
}

function normalizeSearchQuery(value) {
  return String(value || "").trim().toLowerCase();
}

function matchesSearchQuery(user, query) {
  if (!query) return true;
  return user.email.toLowerCase().includes(query) || String(user.username || "").toLowerCase().includes(query);
}

function compareUsers(a, b) {
  if (Boolean(a.email) !== Boolean(b.email)) return a.email ? -1 : 1;
  return a.email.localeCompare(b.email) || a.username.localeCompare(b.username);
}

async function scanUsers(include, context) {
  const collected = [];
  let paginationToken;
  let pages = 0;

  do {
    const response = await cognitoClient.send(
      new ListUsersCommand({
        UserPoolId: USER_POOL_ID,
        Limit: 60,
        ...(paginationToken ? { PaginationToken: paginationToken } : {}),
      })
    );
    for (const user of response.Users || []) {
      const mapped = mapCognitoUser(user);
      if (include(mapped)) {
        collected.push({ user: mapped, sub: subOf(user) });
      }
    }
    paginationToken = response.PaginationToken;
    pages += 1;
  } while (paginationToken && pages < MAX_LIST_PAGES && !outOfTime(context));

  const truncated = Boolean(paginationToken);
  if (truncated) {
    console.warn(`scanUsers stopped after ${pages} pages; the user list is truncated.`);
  }

  return { users: (await withProfileFields(collected)).sort(compareUsers), truncated };
}

function subOf(cognitoUser) {
  return (cognitoUser.Attributes || []).find((attribute) => attribute.Name === "sub")?.Value || "";
}

const BATCH_GET_SIZE = 100;
const BATCH_GET_ATTEMPTS = 5;

// A failed lookup shows blank fields rather than failing the whole list.
async function withProfileFields(entries) {
  if (!REGIONS_ENABLED && !PROFILE_FORM_ENABLED) return entries.map(({ user }) => user);
  const projection = PROFILE_FORM_ENABLED ? "pk, applicant_type, organization, locations" : "pk, #rg";
  const names = PROFILE_FORM_ENABLED ? undefined : { "#rg": "region" };
  const fieldsOf = PROFILE_FORM_ENABLED
    ? (item) => ({
        applicantType: typeof item?.applicant_type === "string" ? item.applicant_type : "",
        organization: typeof item?.organization === "string" ? item.organization : "",
        locations: Array.isArray(item?.locations) ? item.locations.filter((l) => typeof l === "string") : [],
      })
    : (item) => ({ region: typeof item?.region === "string" ? item.region : "" });
  const bySub = new Map();
  try {
    const subs = [...new Set(entries.map(({ sub }) => sub).filter(Boolean))];
    for (let i = 0; i < subs.length; i += BATCH_GET_SIZE) {
      let keys = subs.slice(i, i + BATCH_GET_SIZE).map((sub) => marshall({ pk: `USER#${sub}`, sk: "PROFILE" }));
      for (let attempt = 0; keys.length && attempt < BATCH_GET_ATTEMPTS; attempt += 1) {
        const response = await dynamoClient.send(
          new BatchGetItemCommand({
            RequestItems: {
              [ANALYTICS_TABLE_NAME]: {
                Keys: keys,
                ProjectionExpression: projection,
                ...(names && { ExpressionAttributeNames: names }),
              },
            },
          })
        );
        for (const raw of response.Responses?.[ANALYTICS_TABLE_NAME] || []) {
          const item = unmarshall(raw);
          bySub.set(String(item.pk).slice("USER#".length), item);
        }
        keys = response.UnprocessedKeys?.[ANALYTICS_TABLE_NAME]?.Keys || [];
      }
    }
  } catch (error) {
    console.error("Profile lookup failed:", error);
  }
  return entries.map(({ user, sub }) => ({ ...user, ...fieldsOf(bySub.get(sub)) }));
}

async function getTargetUser(username) {
  try {
    const response = await cognitoClient.send(
      new AdminGetUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: username,
      })
    );
    return mapAdminGetUser(response);
  } catch (error) {
    if (error?.name === "UserNotFoundException") {
      return null;
    }
    throw error;
  }
}

function mapCognitoUser(user) {
  return mapAttributes(user.Username, user.UserStatus, user.Enabled, user.Attributes);
}

// AdminGetUser exposes attributes as UserAttributes (top level), unlike ListUsers.
function mapAdminGetUser(response) {
  const sub = (response.UserAttributes || []).find((attribute) => attribute.Name === "sub")?.Value || "";
  return {
    ...mapAttributes(response.Username, response.UserStatus, response.Enabled, response.UserAttributes),
    sub,
  };
}

function mapAttributes(username, status, enabled, rawAttributes) {
  const attributes = Object.fromEntries(
    (rawAttributes || []).map((attribute) => [attribute.Name, attribute.Value || ""])
  );

  return {
    username: username || "",
    email: String(attributes.email || "").trim().toLowerCase(),
    status: status || "UNKNOWN",
    enabled: enabled !== false,
    roles: parseRoles(attributes["custom:role"]),
    state: normalizeStoredStateCode(attributes["custom:state"]),
  };
}

function respond(statusCode, body) {
  return {
    statusCode,
    headers,
    body: JSON.stringify(body),
  };
}
