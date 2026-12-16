/**
 * What happened to the applications users wrote: they record an outcome per application, are
 * reminded once the grant's deadline has passed, and admins read every outcome in their scope.
 *
 * Env: OUTCOME_TABLE_NAME, DRAFT_TABLE_NAME, NOFO_METADATA_TABLE_NAME, ANALYTICS_TABLE_NAME,
 * USER_POOL_ID, SUPPORTED_STATES
 */

import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import {
  DEIDENTIFIED_USER_PREFIX,
  getAuthenticatedUserId,
  grantDeadline,
  httpError,
  jsonResponse,
  listCognitoUsers,
  parseJsonBody,
  profileKey,
  readGrantMetadata,
  requireAdmin,
  resolveCallerScope,
  effectiveStateCode,
  supportedStateCode,
} from "grantwell-shared";

const region = process.env.AWS_REGION || "us-east-1";
const dynamo = new DynamoDBClient({ region });
const cognito = new CognitoIdentityProviderClient({ region });

const OUTCOME_TABLE = process.env.OUTCOME_TABLE_NAME;
const DRAFT_TABLE = process.env.DRAFT_TABLE_NAME;
const NOFO_TABLE = process.env.NOFO_METADATA_TABLE_NAME;
const ANALYTICS_TABLE = process.env.ANALYTICS_TABLE_NAME;
const USER_POOL_ID = process.env.USER_POOL_ID;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const REMIND_EVERY_MS = 60 * DAY_MS;
export const ROLLING_FIRST_REMINDER_MS = 90 * DAY_MS;
const MAX_AMOUNT = 1_000_000_000_000;
const MAX_SNOOZE_IDS = 100;
const MAX_LIST_PAGES = 50;
/** Holds when this deployment started reminding; applications last edited before then never prompt. */
export const REMINDERS_FROM_KEY = { user_id: "#meta", session_id: "reminders_from" };

/** Which dates and amounts each status needs. "submitted" waits for a decision, so it keeps reminding. */
export const STATUS_FIELDS = {
  submitted: ["submittedDate"],
  awarded: ["decisionDate", "amountAwarded"],
  not_awarded: ["decisionDate"],
  withdrawn: [],
  not_submitted: [],
};

export const handler = async (event) => {
  try {
    const route = event.routeKey || "";
    if (route === "GET /admin/application-outcomes") return await adminList(event);

    const userId = getAuthenticatedUserId(event);
    if (!userId) return jsonResponse(401, { message: "Authenticated user is missing" });

    if (route === "GET /application-outcomes") {
      return jsonResponse(200, { outcomes: (await userOutcomes(userId)).filter((o) => o.status).map(toClient) });
    }
    if (route === "GET /application-outcomes/due") {
      return jsonResponse(200, { due: await dueApplications(userId, Date.now()) });
    }
    if (route === "POST /application-outcomes/snooze") {
      return await snooze(userId, parseJsonBody(event.body, { strict: true }));
    }
    if (route === "PUT /application-outcomes/{sessionId}") {
      const sessionId = decodeURIComponent(event.pathParameters?.sessionId || "");
      const state = effectiveStateCode(event.requestContext?.authorizer?.jwt?.claims?.["custom:state"]);
      return await recordOutcome(userId, state, sessionId, parseJsonBody(event.body, { strict: true }));
    }
    return jsonResponse(404, { message: "Not found" });
  } catch (error) {
    console.error("Application outcomes error:", error);
    return jsonResponse(error?.statusCode || 500, { message: error?.statusCode ? error.message : "Request failed" });
  }
};

/** Grant folder names end in "/", and application titles made from them inherit it. */
const displayName = (text) => String(text || "").replace(/\/+$/, "");

async function queryAll(input) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await dynamo.send(new QueryCommand({ ...input, ExclusiveStartKey }));
    items.push(...(page.Items || []).map((i) => unmarshall(i)));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

function userOutcomes(userId) {
  return queryAll({
    TableName: OUTCOME_TABLE,
    KeyConditionExpression: "user_id = :u",
    ExpressionAttributeValues: marshall({ ":u": userId }),
  });
}

function toClient(row) {
  return {
    sessionId: row.session_id,
    status: row.status,
    submittedDate: row.submitted_date ?? null,
    decisionDate: row.decision_date ?? null,
    amountAwarded: row.amount_awarded ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

function isPastOrToday(isoDate, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false;
  const t = Date.parse(`${isoDate}T00:00:00Z`);
  // A day of slack: "today" in any US time zone can still be tomorrow in UTC.
  return Number.isFinite(t) && t <= now + DAY_MS;
}

export function validateOutcome(body, now = Date.now()) {
  const status = String(body.status || "");
  const needed = STATUS_FIELDS[status];
  if (!needed) throw httpError(400, `status must be one of ${Object.keys(STATUS_FIELDS).join(", ")}`);
  const outcome = { status };
  for (const [field, label] of [["submittedDate", "Date submitted"], ["decisionDate", "Decision date"]]) {
    if (!needed.includes(field)) continue;
    const value = String(body[field] || "");
    if (!isPastOrToday(value, now)) throw httpError(400, `${label} must be a date (YYYY-MM-DD) no later than today`);
    outcome[field] = value;
  }
  if (needed.includes("amountAwarded")) {
    const amount = body.amountAwarded;
    if (!Number.isInteger(amount) || amount < 0 || amount > MAX_AMOUNT) {
      throw httpError(400, "Amount awarded must be a whole number of dollars");
    }
    outcome.amountAwarded = amount;
  }
  return outcome;
}

async function getItem(TableName, key, ProjectionExpression, ExpressionAttributeNames) {
  const res = await dynamo.send(
    new GetItemCommand({ TableName, Key: marshall(key), ProjectionExpression, ExpressionAttributeNames })
  );
  return res.Item ? unmarshall(res.Item) : null;
}

async function recordOutcome(userId, state, sessionId, body) {
  if (!sessionId) throw httpError(400, "sessionId is required");
  const outcome = validateOutcome(body);
  const draft = await getItem(
    DRAFT_TABLE,
    { user_id: userId, session_id: sessionId },
    "title, document_identifier, project_basics"
  );
  if (!draft) return jsonResponse(404, { message: "Application not found" });
  const [existing, profile] = await Promise.all([
    getItem(OUTCOME_TABLE, { user_id: userId, session_id: sessionId }, "created_at"),
    getItem(ANALYTICS_TABLE, profileKey(userId), "organization, #rg", { "#rg": "region" }),
  ]);
  const now = new Date();
  const row = {
    user_id: userId,
    session_id: sessionId,
    status: outcome.status,
    ...(outcome.submittedDate && { submitted_date: outcome.submittedDate }),
    ...(outcome.decisionDate && { decision_date: outcome.decisionDate }),
    ...(outcome.amountAwarded !== undefined && { amount_awarded: outcome.amountAwarded }),
    ...(outcome.status === "submitted" && { next_reminder_at: new Date(now.getTime() + REMIND_EVERY_MS).toISOString() }),
    // Snapshots, so the row still reads right after the application or account is gone.
    title: displayName(draft.title),
    grant: displayName(draft.document_identifier),
    requested_amount: String(draft.project_basics?.requestedAmount || ""),
    organization: String(profile?.organization || ""),
    region: String(profile?.region || ""),
    state,
    created_at: existing?.created_at || now.toISOString(),
    updated_at: now.toISOString(),
  };
  await dynamo.send(new PutItemCommand({ TableName: OUTCOME_TABLE, Item: marshall(row) }));
  return jsonResponse(200, toClient(row));
}

async function snooze(userId, body) {
  const ids = Array.isArray(body.sessionIds) ? [...new Set(body.sessionIds.map(String).filter(Boolean))] : [];
  if (ids.length === 0 || ids.length > MAX_SNOOZE_IDS) throw httpError(400, `sessionIds must list 1 to ${MAX_SNOOZE_IDS} applications`);
  const until = new Date(Date.now() + REMIND_EVERY_MS).toISOString();
  for (const sessionId of ids) {
    await dynamo.send(
      new UpdateItemCommand({
        TableName: OUTCOME_TABLE,
        Key: marshall({ user_id: userId, session_id: sessionId }),
        UpdateExpression: "SET next_reminder_at = :n",
        ExpressionAttributeValues: marshall({ ":n": until }),
      })
    );
  }
  return jsonResponse(200, { snoozedUntil: until });
}

let remindersFrom;

/** The first call after the feature deploys stamps the start; every later call reads it back. */
async function remindersFromMs() {
  if (remindersFrom !== undefined) return remindersFrom;
  const now = new Date().toISOString();
  try {
    await dynamo.send(
      new PutItemCommand({
        TableName: OUTCOME_TABLE,
        Item: marshall({ ...REMINDERS_FROM_KEY, started_at: now }),
        ConditionExpression: "attribute_not_exists(user_id)",
      })
    );
    remindersFrom = Date.parse(now);
  } catch (error) {
    if (error?.name !== "ConditionalCheckFailedException") throw error;
    const row = await getItem(OUTCOME_TABLE, REMINDERS_FROM_KEY, "started_at");
    remindersFrom = Date.parse(row?.started_at);
  }
  return remindersFrom;
}

function hasProjectBasics(draft) {
  const basics = draft.project_basics;
  return Boolean(basics && typeof basics === "object" && Object.values(basics).some((v) => String(v ?? "").trim()));
}

const easternDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Midnight Eastern after the grant's deadline day; null for rolling or unknown deadlines. */
export function deadlinePassedMs(nofo) {
  const { deadline } = grantDeadline(nofo);
  if (!deadline) return null;
  const [y, m, d] = deadline.split("-").map(Number);
  for (const utcHour of [4, 5]) {
    const t = Date.UTC(y, m - 1, d + 1, utcHour);
    if (easternDate.format(t) !== deadline && easternDate.format(t - HOUR_MS) === deadline) return t;
  }
  return null;
}

/**
 * When an application is next due for the reminder, or null when it never is again: the deadline
 * has to pass first (rolling or undated grants: 90 days after the last edit), and a snooze or a
 * "submitted" answer pushes it out. Any other outcome is final. A grant without a metadata row
 * (deleted, or its read failed) is never due: that is not the same as rolling.
 */
export function dueAtMs(draft, nofo, outcome) {
  if (!nofo) return null;
  if (outcome?.status && outcome.status !== "submitted") return null;
  const first = deadlinePassedMs(nofo) ?? Date.parse(draft.last_modified) + ROLLING_FIRST_REMINDER_MS;
  if (!Number.isFinite(first)) return null;
  const next = outcome?.next_reminder_at ? Date.parse(outcome.next_reminder_at) : NaN;
  return Number.isFinite(next) ? Math.max(first, next) : first;
}

async function dueApplications(userId, now) {
  const [drafts, outcomes] = await Promise.all([
    queryAll({
      TableName: DRAFT_TABLE,
      KeyConditionExpression: "user_id = :u",
      ExpressionAttributeValues: marshall({ ":u": userId }),
      ProjectionExpression: "session_id, title, document_identifier, project_basics, last_modified",
    }),
    userOutcomes(userId),
  ]);
  const from = await remindersFromMs();
  const withBasics = drafts.filter((d) => hasProjectBasics(d) && Date.parse(d.last_modified) >= from);
  const outcomeBySession = new Map(outcomes.map((o) => [o.session_id, o]));
  const nofos = await readGrantMetadata(dynamo, NOFO_TABLE, withBasics.map((d) => d.document_identifier));
  return withBasics
    .map((draft) => {
      const nofo = nofos.get(draft.document_identifier);
      const outcome = outcomeBySession.get(draft.session_id);
      return { draft, nofo, outcome, dueAt: dueAtMs(draft, nofo, outcome) };
    })
    .filter(({ dueAt }) => dueAt !== null && dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt)
    .map(({ draft, nofo, outcome }) => ({
      sessionId: draft.session_id,
      title: displayName(draft.title),
      grant: displayName(draft.document_identifier),
      deadline: grantDeadline(nofo).deadline,
      status: outcome?.status ?? null,
      submittedDate: outcome?.submitted_date ?? null,
    }));
}

async function scanOutcomes() {
  const rows = [];
  let ExclusiveStartKey;
  do {
    const page = await dynamo.send(new ScanCommand({ TableName: OUTCOME_TABLE, ExclusiveStartKey }));
    rows.push(...(page.Items || []).map((i) => unmarshall(i)));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows.filter((r) => r.status);
}

async function emailsBySub() {
  const emails = new Map();
  const { users, truncated } = await listCognitoUsers(cognito, USER_POOL_ID, { maxPages: MAX_LIST_PAGES });
  for (const user of users) {
    const attrs = Object.fromEntries((user.Attributes || []).map((a) => [a.Name, a.Value || ""]));
    if (attrs.sub) emails.set(attrs.sub, String(attrs.email || "").toLowerCase());
  }
  if (truncated) console.warn(`ListUsers hit the ${MAX_LIST_PAGES}-page cap; some emails are blank.`);
  return emails;
}

async function adminList(event) {
  const forbidden = requireAdmin(event);
  if (forbidden) return forbidden;
  const scope = resolveCallerScope(event);
  const stateFilter =
    scope.role === "stateAdmin" ? scope.state : supportedStateCode(event.queryStringParameters?.state) || null;

  const [rows, emails] = await Promise.all([scanOutcomes(), emailsBySub()]);
  const outcomes = rows
    .filter((r) => !stateFilter || r.state === stateFilter)
    .map((r) => ({
      email: r.user_id.startsWith(DEIDENTIFIED_USER_PREFIX) ? "" : emails.get(r.user_id) || "",
      deleted: r.user_id.startsWith(DEIDENTIFIED_USER_PREFIX),
      organization: r.organization || "",
      region: r.region || "",
      state: r.state || "",
      grant: displayName(r.grant),
      title: displayName(r.title),
      status: r.status,
      requestedAmount: r.requested_amount || "",
      amountAwarded: r.amount_awarded ?? null,
      submittedDate: r.submitted_date ?? null,
      decisionDate: r.decision_date ?? null,
      updatedAt: r.updated_at ?? null,
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return jsonResponse(200, { outcomes, generatedAt: new Date().toISOString() });
}
