import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BASE_ENV, claims as as, loadHandler, post } from "./handler-harness";

const ddb = mockClient(DynamoDBClient);
const s3 = mockClient(S3Client);
const sqs = mockClient(SQSClient);

const ENV = {
  ...BASE_ENV,
  BUCKET: "nofos-bucket",
  ARTIFACTS_BUCKET: "grant-artifacts",
  NOFO_METADATA_TABLE_NAME: "nofos",
  REVIEW_TABLE_NAME: "reviews",
  QUEUE_URL: "https://sqs/queue",
};

const load = (path: string) => loadHandler(path, ENV);

let rows: Record<string, Record<string, unknown>>;
beforeEach(() => {
  rows = {
    Unscoped: { nofo_name: "Unscoped", status: "active" },
    Federal: { nofo_name: "Federal", scope: "federal", status: "active" },
  };
  for (const m of [ddb, s3, sqs]) m.reset();
  ddb.on(GetItemCommand).callsFake(({ Key }) => {
    const row = rows[unmarshall(Key).nofo_name];
    return row ? { Item: marshall(row) } : {};
  });
  ddb.on(UpdateItemCommand).resolves({});
  s3.on(ListObjectsV2Command).callsFake(({ Prefix }) => ({ Contents: [{ Key: `${Prefix}NOFO-File-PDF` }] }));
  s3.on(PutObjectCommand).resolves({});
  sqs.on(SendMessageCommand).resolves({});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const stagesSet = () =>
  ddb.commandCalls(UpdateItemCommand).filter((c) => String(c.args[0].input.UpdateExpression).includes("processing_status"));

describe("a grant whose row records no scope", () => {
  it("is refused by Reprocess before anything is queued", async () => {
    const reprocess = await load("nofo-pipeline/reprocess");
    const res = await reprocess(post(as(["Developer"]), { nofoName: "Unscoped" }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toMatch(/no recorded type .* A developer or moderator can set it/);
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(stagesSet()).toHaveLength(0);

    expect((await reprocess(post(as(["Developer"]), { nofoName: "Federal" }))).statusCode).toBe(200);
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(1);
  });

  it("Reprocess says to try again only when the grant row read may succeed on retry", async () => {
    const reprocess = await load("nofo-pipeline/reprocess");
    const run = async (error: Error) => {
      ddb.on(GetItemCommand).rejects(error);
      return reprocess(post(as(["Developer"]), { nofoName: "Federal" }));
    };
    const throttled = await run(Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException", $retryable: { throttling: true }, $metadata: { httpStatusCode: 400 } }));
    expect(throttled.statusCode).toBe(503);
    expect(JSON.parse(throttled.body).error).toBe("The grant couldn't be read. Try again.");
    expect((await run(Object.assign(new Error("Internal"), { name: "InternalServerError", $metadata: { httpStatusCode: 500 } }))).statusCode).toBe(503);
    const denied = await run(Object.assign(new Error("Not authorized"), { name: "AccessDeniedException", $metadata: { httpStatusCode: 400 } }));
    expect(denied.statusCode).toBe(500);
    expect(JSON.parse(denied.body).error).toBe("The grant couldn't be read.");
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("gets no re-upload URL from the review", async () => {
    const admin = await load("nofo-pipeline/admin");
    const reupload = (nofoName: string) =>
      admin(post(as(["Developer"]), { nofoName, fileType: "application/pdf" }, "/admin/reupload-nofo"));
    const res = await reupload("Unscoped");
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toMatch(/no recorded type/);
    expect((await reupload("Federal")).statusCode).toBe(200);
  });
});

describe("upload", () => {
  it("fails, signing nothing, when the grant's scope can't be recorded", async () => {
    ddb.on(UpdateItemCommand).rejects(Object.assign(new Error("Throttled"), { name: "ProvisionedThroughputExceededException" }));
    const upload = await load("landing-page/upload-nofos");
    const res = await upload(post(as(["Developer"]), { fileName: "New Grant/NOFO-File-PDF", fileType: "application/pdf", scope: "federal" }));
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ message: "The grant's type couldn't be saved. Try the upload again." });
    expect(JSON.parse(res.body).signedUrl).toBeUndefined();
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  const request = { fileName: "New Grant/NOFO-File-PDF", fileType: "application/pdf", scope: "state", state: "MA" };

  it("records the grant's type, category, agency and rolling flag in the same write as its scope, and says so", async () => {
    const upload = await load("landing-page/upload-nofos");
    const res = await upload(post(as(["Developer"]), { ...request, grantType: "quasi", category: " Energy ", agency: " DOER ", isRolling: true }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).grantDetailsSaved).toBe(true);
    const writes = ddb.commandCalls(UpdateItemCommand).map((c) => c.args[0].input);
    expect(writes).toHaveLength(1);
    expect(unmarshall(writes[0].ExpressionAttributeValues!)).toMatchObject({
      ":scope": "state",
      ":state": "MA",
      ":grant_type": "quasi",
      ":category": "Energy",
      ":agency": "DOER",
      ":is_rolling": "true",
    });
  });

  it("clears the agency when it is given empty", async () => {
    const upload = await load("landing-page/upload-nofos");
    await upload(post(as(["Developer"]), { ...request, agency: "  " }));
    const values = ddb.commandCalls(UpdateItemCommand)[0].args[0].input.ExpressionAttributeValues!;
    expect(values[":agency"]).toEqual({ NULL: true });
  });

  it("says nothing about details it wasn't given, writing only the scope", async () => {
    const upload = await load("landing-page/upload-nofos");
    const res = await upload(post(as(["Developer"]), request));
    expect(JSON.parse(res.body)).not.toHaveProperty("grantDetailsSaved");
    expect(ddb.commandCalls(UpdateItemCommand)[0].args[0].input.UpdateExpression).toBe("SET #scope = :scope, #state = :state, updated_at = :now");
  });

  it.each([
    [{ grantType: "regional" }, "grantType must be 'federal', 'state', 'quasi' or 'philanthropic'"],
    [{ grantType: "federal" }, "A federal grant must be uploaded with scope 'federal'"],
    [{ grantType: "state", scope: "federal", state: undefined }, "A state grant must be uploaded with scope 'state'"],
    [{ category: " " }, "category can't be empty"],
    [{ agency: 7 }, "agency must be text"],
    [{ isRolling: "yes" }, "isRolling must be true or false"],
  ])("refuses %o, writing and signing nothing", async (details, message) => {
    const upload = await load("landing-page/upload-nofos");
    const res = await upload(post(as(["Developer"]), { ...request, ...details }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ message });
    expect(ddb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
});
