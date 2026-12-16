import { mockClient } from "aws-sdk-client-mock";
import {
  BatchGetItemCommand,
  BatchWriteItemCommand,
  ConditionalCheckFailedException,
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noSuchKey } from "./handler-harness";

const ddb = mockClient(DynamoDBClient);
const s3 = mockClient(S3Client);
const lambda = mockClient(LambdaClient);

const ENV = {
  REVIEW_TABLE_NAME: "reviews",
  NOFO_METADATA_TABLE_NAME: "nofos",
  SUPPORTED_STATES: JSON.stringify([
    { code: "MA", name: "Massachusetts" },
    { code: "CO", name: "Colorado" },
  ]),
};

async function load(env: Record<string, string> = {}) {
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries({ ...ENV, ...env })) vi.stubEnv(k, v);
  vi.resetModules();
  return (await import("../../lib/chatbot-api/functions/nofo-pipeline/admin/index.mjs")).handler;
}

type Review = { nofo_name: string; review_id: string; status: string; created_at: string };
type Meta = Record<string, unknown>;

const review = (nofo_name: string, status: string, created_at = "2026-10-01T12:00:00Z"): Review => ({
  nofo_name,
  review_id: `${nofo_name}-r`,
  status,
  created_at,
});

// "Today" is 2026-10-09 in Eastern time for every test unless one moves the clock.
const REVIEWS: Review[] = [
  review("Far Grant", "pending_review"),
  review("Old Grant", "pending_review"),
  review("Soon Grant", "pending_review", "2026-09-20T12:00:00Z"),
  review("No Deadline Grant", "pending_review"),
  review("Other State Expired", "pending_review"),
  review("Later Grant", "pending_review"),
  review("Failed Expired", "failed"),
  review("Rolling Grant", "needs_reupload"),
  review("Approved Expired", "approved"),
];
const META: Meta[] = [
  { nofo_name: "Soon Grant", expiration_date: "2026-10-12", status: "active", scope: "state", state: "MA" },
  { nofo_name: "Later Grant", expiration_date: "2026-11-01", status: "active", scope: "federal" },
  { nofo_name: "Far Grant", expiration_date: "2027-01-01", status: "active", scope: "state", state: "MA" },
  { nofo_name: "Old Grant", expiration_date: "2026-09-01", status: "archived", scope: "state", state: "MA" },
  { nofo_name: "Failed Expired", expiration_date: "2026-10-08T23:59:59Z", status: "active", scope: "federal" },
  { nofo_name: "Rolling Grant", expiration_date: "2026-01-01", is_rolling: "true", status: "active", scope: "state", state: "MA" },
  { nofo_name: "Other State Expired", expiration_date: "2026-08-01", status: "active", scope: "state", state: "CO" },
  { nofo_name: "Approved Expired", expiration_date: "2026-01-01", status: "active", scope: "state", state: "MA" },
];

function serve(reviews: Review[] = REVIEWS, meta: Meta[] = META) {
  ddb.on(QueryCommand).callsFake((input) => {
    const status = unmarshall(input.ExpressionAttributeValues)[":status"];
    return { Items: reviews.filter((r) => r.status === status).map((r) => marshall(r)) };
  });
  ddb.on(ScanCommand).resolves({ Items: reviews.map((r) => marshall(r)) });
  ddb.on(BatchGetItemCommand).callsFake((input) => {
    const [table, req] = Object.entries(input.RequestItems as Record<string, { Keys: any[] }>)[0];
    const names = new Set(req.Keys.map((k) => unmarshall(k).nofo_name));
    return { Responses: { [table]: meta.filter((m) => names.has(m.nofo_name)).map((m) => marshall(m)) } };
  });
  ddb.on(UpdateItemCommand).resolves({});
}

const event = (
  method: string,
  path: string,
  opts: { roles?: string[]; state?: string; query?: Record<string, string>; body?: Record<string, unknown> } = {}
) => ({
  requestContext: {
    http: { method, path },
    authorizer: {
      jwt: {
        claims: {
          "custom:role": JSON.stringify(opts.roles ?? (opts.state ? ["Admin"] : ["Moderator"])),
          ...(opts.state ? { "custom:state": opts.state } : {}),
          email: "admin@example.org",
        },
      },
    },
  },
  queryStringParameters: opts.query,
  body: opts.body && JSON.stringify(opts.body),
});

const list = async (handler: any, opts = {}) => {
  const res = await handler(event("GET", "/admin/processing-reviews", opts));
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body);
};

const closeExpired = async (handler: any, opts = {}) =>
  handler(event("POST", "/admin/processing-reviews/close-expired", opts));

const updates = () => ddb.commandCalls(UpdateItemCommand).map((c) => c.args[0].input);

beforeEach(() => {
  ddb.reset();
  s3.reset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-09T14:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

describe("deadline helpers", () => {
  it("counts days in Eastern time, so late evening still belongs to that day", async () => {
    const { grantDeadline } = await import("grantwell-shared");
    const lateEvening = new Date("2026-10-10T02:30:00Z"); // 22:30 on Oct 9 in New York
    expect(grantDeadline({ expiration_date: "2026-10-09" }, lateEvening)).toEqual({
      deadline: "2026-10-09",
      daysLeft: 0,
      urgency: "due_soon",
    });
    expect(grantDeadline({ expiration_date: "2026-10-08T23:59:59Z" }, lateEvening).urgency).toBe("expired");
  });

  it("labels ≤7 days, ≤30 days and past, and nothing further out or unknown", async () => {
    const { grantDeadline, deadlineLabel } = await import("grantwell-shared");
    const label = (d: string | undefined) => deadlineLabel(grantDeadline(d ? { expiration_date: d } : undefined));
    expect(label("2026-10-09")).toBe("Due today");
    expect(label("2026-10-10")).toBe("Due in 1 day");
    expect(label("2026-10-16")).toBe("Due in 7 days");
    expect(grantDeadline({ expiration_date: "2026-10-17" }).urgency).toBe("upcoming");
    expect(label("2026-11-08")).toBe("Due in 30 days");
    expect(label("2026-11-09")).toBe("");
    expect(label("2026-10-08")).toBe("Expired");
    expect(label(undefined)).toBe("");
    expect(label("not a date")).toBe("");
    expect(label("2026-02-30")).toBe("");
  });

  it("treats a rolling grant as having no deadline", async () => {
    const { grantDeadline } = await import("grantwell-shared");
    expect(grantDeadline({ expiration_date: "2020-01-01", is_rolling: true }).urgency).toBeNull();
  });
});

describe("GET /admin/processing-reviews", () => {
  it("joins each review with its grant's deadline and orders soonest first, unknown next, expired last", async () => {
    serve();
    const body = await list(await load());

    expect(body.reviews.map((r: any) => r.nofo_name)).toEqual([
      "Soon Grant",
      "Later Grant",
      "Far Grant",
      "No Deadline Grant",
      "Old Grant",
      "Other State Expired",
    ]);
    expect(body.reviews[0]).toMatchObject({ deadline: "2026-10-12", daysLeft: 3, deadlineUrgency: "due_soon", grantStatus: "active" });
    expect(body.reviews[3]).toMatchObject({ deadline: null, daysLeft: null, deadlineUrgency: null, grantStatus: null });
    expect(body.reviews[4]).toMatchObject({ deadlineUrgency: "expired", grantStatus: "archived" });
    // Pending, failed and needs re-upload all count; approved never does.
    expect(body.expiredOpenCount).toBe(3);
  });

  it("reads metadata with one projected BatchGetItem", async () => {
    serve();
    await list(await load());
    const calls = ddb.commandCalls(BatchGetItemCommand);
    expect(calls).toHaveLength(1);
    const req = calls[0].args[0].input.RequestItems!.nofos;
    expect(req.ProjectionExpression).toBe("#n, #e, #s, #sc, #st, #r");
    expect(Object.values(req.ExpressionAttributeNames!)).toContain("expiration_date");
  });

  it("shows a state admin only their state's grants, and counts only those", async () => {
    serve();
    const body = await list(await load(), { state: "MA" });
    expect(body.reviews.map((r: any) => r.nofo_name)).toEqual(["Soon Grant", "Far Grant", "Old Grant"]);
    expect(body.expiredOpenCount).toBe(1);
  });

  it("shows a single-state deployment's admin every review, as a moderator sees them", async () => {
    serve();
    const everything = await list(await load(), { roles: ["Moderator"] });
    const single = await list(await load({ SINGLE_STATE: "MA" }), { state: "MA" });
    expect(single).toEqual(everything);
  });

  it("orders status=all the same way", async () => {
    serve();
    const body = await list(await load(), { query: { status: "all" } });
    expect(body.reviews[0].nofo_name).toBe("Soon Grant");
    expect(body.reviews.at(-1).nofo_name).toBe("Approved Expired");
    expect(body.expiredOpenCount).toBe(3);
  });

  it("still lists reviews without deadlines when metadata can't be read, and hides them from a state admin", async () => {
    serve();
    ddb.on(BatchGetItemCommand).rejects(new Error("throttled"));
    const handler = await load();
    const body = await list(handler);
    expect(body.reviews).toHaveLength(6);
    expect(body.reviews.every((r: any) => r.deadline === null)).toBe(true);
    expect(body.expiredOpenCount).toBe(0);
    expect((await list(handler, { state: "MA" })).reviews).toEqual([]);
  });

  it("asks for at most 100 keys per batch and retries unprocessed keys", async () => {
    const many = Array.from({ length: 150 }, (_, i) => review(`Grant ${i}`, "pending_review"));
    serve(many, many.map((r) => ({ nofo_name: r.nofo_name, expiration_date: "2026-12-01" })));
    let first = true;
    ddb.on(BatchGetItemCommand).callsFake((input) => {
      const keys = input.RequestItems.nofos.Keys;
      if (first) {
        first = false;
        return { Responses: { nofos: [] }, UnprocessedKeys: { nofos: { Keys: keys } } };
      }
      return {
        Responses: {
          nofos: keys.map((k: any) => marshall({ nofo_name: unmarshall(k).nofo_name, expiration_date: "2026-12-01" })),
        },
      };
    });
    const body = await list(await load());
    const sizes = ddb.commandCalls(BatchGetItemCommand).map((c) => c.args[0].input.RequestItems!.nofos.Keys!.length);
    expect(sizes).toEqual([100, 100, 50]);
    expect(body.reviews.every((r: any) => r.deadline === "2026-12-01")).toBe(true);
  });
});

describe("POST /admin/processing-reviews/close-expired", () => {
  it("supersedes every open review on an expired grant, recording who and when, and writes nothing else", async () => {
    serve();
    const res = await closeExpired(await load());

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ closed: 3 });
    const written = updates();
    expect(written.map((u) => unmarshall(u.Key!).nofo_name).sort()).toEqual(["Failed Expired", "Old Grant", "Other State Expired"]);
    for (const u of written) {
      expect(u.TableName).toBe("reviews");
      expect(u.ConditionExpression).toBe("#s = :was");
      expect(unmarshall(u.ExpressionAttributeValues!)).toMatchObject({
        ":closed": "superseded",
        ":by": "admin@example.org",
        ":now": "2026-10-09T14:00:00.000Z",
        ":notes": "Closed: grant expired",
      });
    }
    for (const cmd of [PutItemCommand, DeleteItemCommand, BatchWriteItemCommand]) {
      expect(ddb.commandCalls(cmd)).toHaveLength(0);
    }
  });

  it("only closes a state admin's own state's grants", async () => {
    serve();
    const res = await closeExpired(await load(), { state: "MA" });
    expect(JSON.parse(res.body)).toEqual({ closed: 1 });
    expect(updates().map((u) => unmarshall(u.Key!).nofo_name)).toEqual(["Old Grant"]);
  });

  it("skips a review someone else acted on in the meantime", async () => {
    serve();
    ddb
      .on(UpdateItemCommand, { Key: marshall({ nofo_name: "Old Grant", review_id: "Old Grant-r" }) })
      .rejects(new ConditionalCheckFailedException({ message: "changed", $metadata: {} }));
    const res = await closeExpired(await load());
    expect(JSON.parse(res.body)).toEqual({ closed: 2 });
  });

  it("refuses an admin with no state", async () => {
    serve();
    const res = await closeExpired(await load(), { roles: ["Admin"] });
    expect(res.statusCode).toBe(403);
    expect(updates()).toHaveLength(0);
  });

  it("refuses a non-admin before reading anything", async () => {
    serve();
    const res = await closeExpired(await load(), { roles: ["User"] });
    expect(res.statusCode).toBe(403);
    expect(ddb.calls()).toHaveLength(0);
  });
});

describe("GET /admin/processing-metrics", () => {
  const metrics = async (handler: any, opts = {}) => handler(event("GET", "/admin/processing-metrics", opts));

  it("refuses a state admin on a multi-state site before counting anything", async () => {
    serve();
    const res = await metrics(await load(), { state: "MA" });
    expect(res.statusCode).toBe(403);
    expect(ddb.calls()).toHaveLength(0);
  });

  it("counts for a Developer, a moderator, and a single-state site's admin", async () => {
    serve();
    const callers: [Record<string, string>, { roles?: string[]; state?: string }][] = [
      [{}, { roles: ["Developer"] }],
      [{}, { roles: ["Moderator"] }],
      [{ SINGLE_STATE: "MA" }, { state: "MA" }],
    ];
    for (const [env, opts] of callers) {
      const res = await metrics(await load(env), opts);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toHaveProperty("metrics.pendingCount");
    }
  });
});

describe("POST /admin/processing-reviews/{nofoName}/reject", () => {
  it("does nothing destructive for a review id that doesn't exist", async () => {
    ddb.on(GetItemCommand).callsFake(({ TableName }) =>
      TableName === "nofos"
        ? { Item: marshall({ nofo_name: "Mine", scope: "state", state: "MA", status: "quarantined" }) }
        : {}
    );
    const res = await (await load())(
      event("POST", "/admin/processing-reviews/Mine/reject", { state: "MA", body: { reviewId: "made-up" } })
    );
    expect(res.statusCode).toBe(404);
    expect(s3.calls()).toHaveLength(0);
    for (const cmd of [UpdateItemCommand, DeleteItemCommand, BatchWriteItemCommand]) {
      expect(ddb.commandCalls(cmd)).toHaveLength(0);
    }
  });
});

describe("POST /admin/processing-reviews/{nofoName}/needs-reupload", () => {
  const markNeedsReupload = async (body: Record<string, unknown>) =>
    (await load())(event("POST", "/admin/processing-reviews/Mine/needs-reupload", { state: "MA", body }));

  beforeEach(() => {
    ddb.on(GetItemCommand).callsFake(({ TableName, Key }) => {
      if (TableName === "nofos") return { Item: marshall({ nofo_name: "Mine", scope: "state", state: "MA", status: "quarantined" }) };
      return unmarshall(Key).review_id === "r1" ? { Item: marshall({ nofo_name: "Mine", review_id: "r1", status: "pending_review" }) } : {};
    });
    ddb.on(UpdateItemCommand).resolves({});
  });

  it("answers 404 for a review id that doesn't exist, writing nothing", async () => {
    const res = await markNeedsReupload({ reviewId: "made-up", notes: "Wrong file" });
    expect(res.statusCode).toBe(404);
    expect(ddb.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it("marks an existing review as needing a re-upload, with the notes", async () => {
    const res = await markNeedsReupload({ reviewId: "r1", notes: "Wrong file" });
    expect(res.statusCode).toBe(200);
    const [update] = updates();
    expect(update).toMatchObject({ TableName: "reviews", Key: marshall({ nofo_name: "Mine", review_id: "r1" }) });
    expect(unmarshall(update.ExpressionAttributeValues!)).toMatchObject({ ":status": "needs_reupload", ":notes": "Wrong file" });
  });
});

describe("approving and rejecting a held grant", () => {
  const SUMMARY = {
    GrantName: "Grant A",
    EligibilityCriteria: [{ item: "Cities", description: "Cities and towns may apply." }],
    RequiredDocuments: [],
    ProjectNarrativeSections: [],
    KeyDeadlines: [{ item: "Deadline", description: "Applications are due March 1, 2027." }],
    application_deadline: "2027-03-01",
  };
  const QUESTIONS = { totalQuestions: 1, questions: [{ id: 1, question: "Describe the need." }] };
  const HELD_ENV = { BUCKET: "nofo-bucket", ARTIFACTS_BUCKET: "grant-artifacts", PUBLISH_FUNCTION_NAME: "stack-PublishFunction" };
  const asDeveloper = async (grant: string, action: string, body: Record<string, unknown> = { reviewId: "r1" }) =>
    (await load(HELD_ENV))({
      requestContext: {
        http: { method: "POST", path: `/admin/processing-reviews/${encodeURIComponent(grant)}/${action}` },
        authorizer: { jwt: { claims: { "custom:role": JSON.stringify(["Developer"]), email: "dev@example.org" } } },
      },
      body: JSON.stringify(body),
    });
  const publishPayload = () => {
    const call = lambda.commandCalls(InvokeCommand).find((c) => c.args[0].input.FunctionName === "stack-PublishFunction")!;
    return JSON.parse(String(call.args[0].input.Payload));
  };
  const metadataWrites = () => updates().filter((i) => i.TableName === "nofos");

  beforeEach(() => {
    lambda.reset();
    lambda.on(InvokeCommand).resolves({ StatusCode: 200 });
    ddb.on(QueryCommand).resolves({ Items: [] });
    ddb.on(PutItemCommand).resolves({});
    ddb.on(DeleteItemCommand).resolves({});
    ddb.on(UpdateItemCommand).resolves({});
    s3.on(GetObjectCommand).rejects(noSuchKey());
    s3.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3.on(HeadObjectCommand).resolves({});
    s3.on(DeleteObjectsCommand).resolves({});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  describe("restoring a held grant's status", () => {
    const approve = async (row: Record<string, unknown>) => {
      ddb.on(GetItemCommand).callsFake((input) =>
        input.TableName === "reviews"
          ? { Item: marshall({ nofo_name: "Old Grant", review_id: "r1", status: "pending_review", extractedSummary: JSON.stringify(SUMMARY), extractedQuestions: JSON.stringify(QUESTIONS), ...row }) }
          : { Item: marshall({ nofo_name: "Old Grant", status: "quarantined", scope: "federal" }) }
      );
      const res = await asDeveloper("Old Grant", "approve");
      expect(res.statusCode).toBe(200);
      return publishPayload();
    };

    it("approving a grant that was archived publishes it back as archived", async () => {
      expect(await approve({ previous_status: "archived" })).toMatchObject({ nofoName: "Old Grant", publishStatus: "archived" });
    });

    it("approving any other held grant publishes it as active", async () => {
      expect(await approve({ previous_status: "active" })).not.toHaveProperty("publishStatus");
      lambda.resetHistory();
      expect(await approve({})).not.toHaveProperty("publishStatus");
    });
  });

  describe("a grant that is already live", () => {
    const withRow = (row: Record<string, unknown> | null, review: Record<string, unknown> = {}) =>
      ddb.on(GetItemCommand).callsFake((input) =>
        input.TableName === "reviews"
          ? { Item: marshall({ nofo_name: "Live Grant", review_id: "r1", status: "pending_review", extractedSummary: JSON.stringify(SUMMARY), extractedQuestions: JSON.stringify(QUESTIONS), ...review }) }
          : row ? { Item: marshall({ nofo_name: "Live Grant", scope: "federal", ...row }) } : {}
      );

    it("approving the held new version publishes it under the grant's current status", async () => {
      withRow({ status: "archived", processing_status: "quarantined" }, { live_status: "active" });

      expect((await asDeveloper("Live Grant", "approve")).statusCode).toBe(200);

      const payload = publishPayload();
      expect(payload).toMatchObject({ nofoName: "Live Grant", mergedSummary: SUMMARY });
      expect(payload).not.toHaveProperty("publishStatus");
    });

    it("rejecting the held new version keeps the live grant, its files and its row", async () => {
      withRow({ status: "active", processing_status: "quarantined" }, { live_status: "active" });

      const res = await asDeveloper("Live Grant", "reject");

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ keptLive: true });
      expect(ddb.commandCalls(DeleteItemCommand)).toHaveLength(0);
      expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
      const rejected = updates().find((i) => i.TableName === "reviews")!;
      expect(unmarshall(rejected.ExpressionAttributeValues!)[":status"]).toBe("rejected");
      expect(metadataWrites().map((i) => i.UpdateExpression)).toEqual([expect.stringContaining("REMOVE processing_status")]);
    });

    it("rejecting the held new version still answers 200 when clearing its processing status fails", async () => {
      withRow({ status: "active", processing_status: "quarantined" }, { live_status: "active" });
      ddb.on(UpdateItemCommand, { TableName: "nofos" }).rejects(new Error("Throttled"));

      const res = await asDeveloper("Live Grant", "reject");

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ keptLive: true });
      expect(unmarshall(updates().find((i) => i.TableName === "reviews")!.ExpressionAttributeValues!)[":status"]).toBe("rejected");
      expect(console.warn).toHaveBeenCalledWith("Could not update processing status:", "Throttled");
    });

    it("rejecting a held grant with no live version still deletes it", async () => {
      withRow({ status: "quarantined", previous_status: "active" });
      s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "Live Grant/NOFO-File-PDF" }] });

      const res = await asDeveloper("Live Grant", "reject");

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).not.toHaveProperty("keptLive");
      expect(ddb.commandCalls(DeleteItemCommand)).toHaveLength(1);
      expect(s3.commandCalls(DeleteObjectsCommand).length).toBeGreaterThan(0);
    });

    it("rejecting refuses, changing nothing, when the grant's row can't be read", async () => {
      ddb.on(GetItemCommand).callsFake((input) => {
        if (input.TableName === "nofos" && !input.ProjectionExpression) throw new Error("Throttled");
        return input.TableName === "reviews" ? { Item: marshall({ nofo_name: "Live Grant", review_id: "r1", status: "pending_review" }) } : { Item: marshall({ nofo_name: "Live Grant", scope: "federal" }) };
      });

      const res = await asDeveloper("Live Grant", "reject");

      expect(res.statusCode).toBe(500);
      expect(ddb.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(ddb.commandCalls(DeleteItemCommand)).toHaveLength(0);
    });

    it("refuses to approve a review with no extracted requirements, pointing to Reprocess", async () => {
      withRow({ status: "quarantined" }, { extractedSummary: null });

      const res = await asDeveloper("Live Grant", "approve");

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe(
        'Review for "Live Grant" has no extracted requirements (failed extraction) — approving it would publish an empty grant. Reprocess it instead.'
      );
      expect(lambda.commandCalls(InvokeCommand)).toHaveLength(0);
    });
  });
});
