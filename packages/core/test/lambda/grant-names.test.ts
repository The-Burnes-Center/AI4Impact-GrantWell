import { mockClient } from "aws-sdk-client-mock";
import {
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ddb = mockClient(DynamoDBClient);
const s3 = mockClient(S3Client);

const ENV = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "example",
  BUCKET: "nofos-bucket",
  ARTIFACTS_BUCKET: "grant-artifacts",
  NOFO_METADATA_TABLE_NAME: "nofos",
  REVIEW_TABLE_NAME: "reviews",
  ENABLE_DYNAMODB_CACHE: "true",
  SUPPORTED_STATES: JSON.stringify([{ code: "MA", name: "Massachusetts" }, { code: "NY", name: "New York" }]),
};

async function load(path: string) {
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.resetModules();
  const [dir, name] = path.split("/");
  return (await import(`../../lib/chatbot-api/functions/${dir}/${name}/index.mjs`)).handler;
}

const shared = async () => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  return import("grantwell-shared");
};

let rows: Record<string, Record<string, unknown>>;
let objects: Record<string, string[]>;
beforeEach(() => {
  rows = {};
  objects = {};
  ddb.reset();
  s3.reset();
  ddb.on(GetItemCommand).callsFake(({ Key }) => {
    const row = rows[unmarshall(Key).nofo_name];
    return row ? { Item: marshall(row, { removeUndefinedValues: true }) } : {};
  });
  ddb.on(PutItemCommand).resolves({});
  ddb.on(UpdateItemCommand).resolves({});
  ddb.on(DeleteItemCommand).resolves({});
  ddb.on(QueryCommand).resolves({ Items: [] });
  s3.on(ListObjectsV2Command).callsFake(({ Bucket, Prefix }) => ({
    Contents: (objects[Bucket] || []).filter((k) => k.startsWith(Prefix)).map((Key) => ({ Key })),
  }));
  s3.on(GetObjectCommand).callsFake(() => ({ Body: Readable.from([Buffer.from("{}")]) }));
  s3.on(PutObjectCommand).resolves({});
  s3.on(CopyObjectCommand).resolves({});
  s3.on(DeleteObjectCommand).resolves({});
  s3.on(DeleteObjectsCommand).resolves({});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const as = (roles: string[], state = "") => ({
  "custom:role": JSON.stringify(roles),
  ...(state ? { "custom:state": state } : {}),
});
const post = (claims: Record<string, string>, body: Record<string, unknown>, path = "/") => ({
  rawPath: path,
  requestContext: { http: { method: "POST", path }, authorizer: { jwt: { claims } } },
  body: JSON.stringify(body),
});
const touchedS3 = () =>
  s3.commandCalls(CopyObjectCommand).length + s3.commandCalls(DeleteObjectCommand).length + s3.commandCalls(DeleteObjectsCommand).length;

describe("grantNameProblem", () => {
  it("refuses the shared folders and anything that leaves the grant's own folder", async () => {
    const { grantNameProblem } = await shared();
    for (const name of ["_pending", "_search", "_verification", "_anything", ".hidden", "pending-conversion", "a..b", "", "  ", 42]) {
      expect(grantNameProblem(name), String(name)).not.toBeNull();
    }
    expect(grantNameProblem("Mine/Other")).not.toBeNull();
    expect(grantNameProblem("Mine/Other", { allowSlash: true })).toBeNull();
    expect(grantNameProblem("_pending/x", { allowSlash: true })).not.toBeNull();
  });

  it("allows ordinary grant names", async () => {
    const { grantNameProblem } = await shared();
    for (const name of ["FY27 Clean Water (Phase II)", "NSF 22-605", "Smith's grant", "pending conversion", "Grant_2026", "$`x"]) {
      expect(grantNameProblem(name), name).toBeNull();
    }
  });

  it("makes the shared file helpers refuse a shared folder", async () => {
    const { deleteArtifacts, deletePending, copyArtifacts, pendingDir } = await shared();
    const client = new S3Client({});
    await expect(deleteArtifacts(client, "_pending")).rejects.toThrow();
    await expect(deletePending(client, "_search")).rejects.toThrow();
    await expect(copyArtifacts(client, "Mine", "_verification")).rejects.toThrow();
    expect(() => pendingDir("_pending")).toThrow();
    expect(touchedS3()).toBe(0);
  });
});

describe("handlers refuse a reserved grant name before touching anything", () => {
  beforeEach(() => {
    rows["_pending"] = { nofo_name: "_pending", scope: "federal", status: "active" };
    objects["nofos-bucket"] = ["_pending/NOFO-File-PDF"];
    objects["grant-artifacts"] = ["_pending/Other Grant/raw-text.txt", "_pending/Third/summary.json"];
  });

  it.each([
    ["landing-page/nofo-delete", { nofoName: "_pending" }],
    ["landing-page/nofo-status", { nofoName: "_pending", status: "archived" }],
    ["landing-page/nofo-rename", { oldName: "_pending", newName: "Mine" }],
    ["landing-page/nofo-promote-copy", { nofoName: "_pending" }],
    ["nofo-pipeline/reprocess", { nofoName: "_pending" }],
  ])("%s", async (path, body) => {
    const res = await (await load(path))(post(as(["Admin"], "MA"), body));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toMatch(/grant name/i);
    expect(touchedS3()).toBe(0);
    expect(ddb.commandCalls(DeleteItemCommand)).toHaveLength(0);
  });

  it("review reject", async () => {
    const handler = await load("nofo-pipeline/admin");
    const path = "/admin/processing-reviews/_pending/reject";
    const res = await handler({ ...post(as(["Admin"], "MA"), { reviewId: "r1" }, path), path });
    expect(res.statusCode).toBe(400);
    expect(touchedS3()).toBe(0);
  });

  it("upload", async () => {
    const res = await (await load("landing-page/upload-nofos"))(
      post(as(["Admin"], "MA"), { fileName: "_pending/NOFO-File-PDF", fileType: "application/pdf", scope: "state", state: "MA" })
    );
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toMatch(/Invalid fileName/);
  });
});

describe("rejecting a review", () => {
  it("does nothing destructive for a review id that doesn't exist", async () => {
    rows["Mine"] = { nofo_name: "Mine", scope: "state", state: "MA", status: "quarantined" };
    objects["nofos-bucket"] = ["Mine/NOFO-File-PDF"];
    const handler = await load("nofo-pipeline/admin");
    const path = "/admin/processing-reviews/Mine/reject";
    const res = await handler({ ...post(as(["Admin"], "MA"), { reviewId: "made-up" }, path), path });
    expect(res.statusCode).toBe(404);
    expect(touchedS3()).toBe(0);
    expect(ddb.commandCalls(DeleteItemCommand)).toHaveLength(0);
  });
});

describe("renaming a grant", () => {
  const rename = async (newName: string) =>
    (await load("landing-page/nofo-rename"))(post(as(["Admin"], "MA"), { oldName: "Mine", newName }));

  beforeEach(() => {
    rows["Mine"] = { nofo_name: "Mine", scope: "state", state: "MA", status: "active" };
    objects["nofos-bucket"] = ["Mine/NOFO-File-PDF", "Mine/NOFO-File-PDF.metadata.json", "Federal/NOFO-File-PDF"];
  });

  it("writes every copy under the new name, even when it holds $ patterns", async () => {
    for (const newName of ["x$`", "x$&", "x$'", "x$1"]) {
      s3.resetHistory();
      expect((await rename(newName)).statusCode).toBe(200);
      const keys = s3.commandCalls(CopyObjectCommand).map((c) => c.args[0].input.Key);
      expect(keys).toEqual([`${newName}/NOFO-File-PDF`, `${newName}/NOFO-File-PDF.metadata.json`]);
      const puts = s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key);
      expect(puts.every((k) => k!.startsWith(`${newName}/`))).toBe(true);
    }
  });

  it("refuses a name whose folder already has files, copying nothing", async () => {
    const res = await rename("Federal");
    expect(res.statusCode).toBe(409);
    expect(touchedS3()).toBe(0);
  });

  it("refuses a reserved or nested new name", async () => {
    for (const newName of ["_pending", "_search", "pending-conversion", "a/b", ".x"]) {
      expect((await rename(newName)).statusCode, newName).toBe(400);
    }
    expect(touchedS3()).toBe(0);
  });
});
