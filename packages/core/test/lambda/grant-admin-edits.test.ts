import { Readable } from "node:stream";
import { mockClient } from "aws-sdk-client-mock";
import { DeleteItemCommand, DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { CopyObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BASE_ENV, claims as as, loadHandler, notFound, post } from "./handler-harness";

const ddb = mockClient(DynamoDBClient);
const s3 = mockClient(S3Client);

const ENV = {
  ...BASE_ENV,
  BUCKET: "nofos-bucket",
  ARTIFACTS_BUCKET: "grant-artifacts",
  NOFO_METADATA_TABLE_NAME: "nofos",
};

const load = (path: string) => loadHandler(`landing-page/${path}`, ENV);

let rows: Record<string, Record<string, unknown>>;
beforeEach(() => {
  rows = {};
  ddb.reset();
  s3.reset();
  ddb.on(GetItemCommand).callsFake(({ Key }) => {
    const row = rows[unmarshall(Key).nofo_name];
    return row ? { Item: marshall(row, { removeUndefinedValues: true }) } : {};
  });
  ddb.on(PutItemCommand).resolves({});
  ddb.on(UpdateItemCommand).resolves({});
  s3.on(GetObjectCommand).callsFake(() => ({ Body: Readable.from([Buffer.from("{}")]) }));
  s3.on(PutObjectCommand).resolves({});
  s3.on(ListObjectsV2Command).callsFake(({ Prefix }) => ({ Contents: [{ Key: `${Prefix}summary.json` }] }));
  s3.on(CopyObjectCommand).resolves({});
  s3.on(HeadObjectCommand).callsFake(({ Key }) => {
    if (String(Key).endsWith("/NOFO-File-PDF")) return { ETag: '"abc123"' };
    throw notFound();
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});


describe("changing a grant's status", () => {
  const setStatus = async (claims: Record<string, string>, nofoName: string) =>
    (await load("nofo-status"))(post(claims, { nofoName, status: "archived" }));

  it("refuses a state admin a grant that records no scope", async () => {
    rows["Old Grant"] = { nofo_name: "Old Grant", status: "active" };
    const res = await setStatus(as(["Admin"], "MA"), "Old Grant");
    expect(res.statusCode).toBe(403);
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it("refuses a state admin a grant with no row, creating nothing, and lets them change their own state's", async () => {
    expect((await setStatus(as(["Admin"], "MA"), "New Grant")).statusCode).toBe(403);
    expect(ddb.commandCalls(PutItemCommand)).toHaveLength(0);
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
    rows["MA Grant"] = { nofo_name: "MA Grant", status: "active", scope: "state", state: "MA" };
    expect((await setStatus(as(["Admin"], "MA"), "MA Grant")).statusCode).toBe(200);
  });

  it("still lets a Developer or moderator change a grant that records no scope", async () => {
    rows["Old Grant"] = { nofo_name: "Old Grant", status: "active" };
    expect((await setStatus(as(["Developer"]), "Old Grant")).statusCode).toBe(200);
    expect((await setStatus(as(["Moderator"]), "Old Grant")).statusCode).toBe(200);
  });

  it("always writes the change to the grant's metadata row, answering JSON without per-function CORS headers", async () => {
    rows["MA Grant"] = { nofo_name: "MA Grant", status: "active", scope: "state", state: "MA", category: "Health" };
    const res = await setStatus(as(["Admin"], "MA"), "MA Grant");
    expect(res.statusCode).toBe(200);
    expect(res.headers).toEqual({ "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" });
    const update = ddb.commandCalls(UpdateItemCommand)[0].args[0].input;
    expect(update.TableName).toBe("nofos");
    expect(unmarshall(update.ExpressionAttributeValues!)[":status"]).toBe("archived");
  });
});

describe("setting a grant's category and agency", () => {
  it("writes them to the requirements under the keys the pipeline and editor use", async () => {
    rows["MA Grant"] = { nofo_name: "MA Grant", status: "active", scope: "state", state: "MA" };
    s3.on(GetObjectCommand).callsFake(() => ({
      Body: Readable.from([Buffer.from(JSON.stringify({ Agency: null, Category: null, agency: "Old", category: "Old" }))]),
    }));
    const res = await (await load("nofo-status"))(post(as(["Developer"]), { nofoName: "MA Grant", category: "Energy", agency: "DOER" }));
    expect(res.statusCode).toBe(200);
    const put = s3.commandCalls(PutObjectCommand).find((c) => c.args[0].input.Key === "MA Grant/summary.json")!;
    const summary = JSON.parse(String(put.args[0].input.Body));
    expect(summary).toMatchObject({ Agency: "DOER", Category: "Energy" });
    expect(summary).not.toHaveProperty("agency");
    expect(summary).not.toHaveProperty("category");
    expect(unmarshall(ddb.commandCalls(UpdateItemCommand)[0].args[0].input.ExpressionAttributeValues!)).toMatchObject({
      ":agency": "DOER",
      ":category": "Energy",
    });
  });
});

describe("deleting a grant", () => {
  const remove = async (nofoName: string) => (await load("nofo-delete"))(post(as(["Developer"]), { nofoName }));

  beforeEach(() => {
    s3.on(ListObjectsV2Command).resolves({});
    s3.on(DeleteObjectsCommand).resolves({});
    s3.on(DeleteObjectCommand).resolves({});
  });

  it("always removes the metadata row, even with no files left", async () => {
    ddb.on(DeleteItemCommand).resolves({ Attributes: marshall({ nofo_name: "Orphan" }) });
    const res = await remove("Orphan");
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).message).toBe("Deleted grant 'Orphan'");
    expect(unmarshall(ddb.commandCalls(DeleteItemCommand)[0].args[0].input.Key!)).toEqual({ nofo_name: "Orphan" });
  });

  it("says a grant that is already gone was not found", async () => {
    ddb.on(DeleteItemCommand).resolves({});
    const res = await remove("Ghost");
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).message).toBe("Grant 'Ghost' not found or already deleted");
  });
});

describe("renaming a grant", () => {
  const rename = async (oldName: string, newName: string) =>
    (await load("nofo-rename"))(post(as(["Developer"]), { oldName, newName }));

  it("says a grant with files but no metadata row was not found, copying nothing", async () => {
    s3.on(ListObjectsV2Command).callsFake(({ Prefix }) => ({ Contents: Prefix === "Ghost/" ? [{ Key: "Ghost/NOFO-File-PDF" }] : [] }));
    const res = await rename("Ghost", "Renamed");
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).message).toBe("Grant 'Ghost' not found");
    expect(s3.commandCalls(CopyObjectCommand)).toHaveLength(0);
  });

  it("says a grant with no files was not found", async () => {
    s3.on(ListObjectsV2Command).resolves({});
    const res = await rename("Ghost", "Renamed");
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).message).toBe("Grant 'Ghost' not found");
  });

  it("always claims the new metadata row and drops the old one", async () => {
    rows["Mine"] = { nofo_name: "Mine", status: "active" };
    s3.on(ListObjectsV2Command).callsFake(({ Prefix }) => ({ Contents: Prefix === "Mine/" ? [{ Key: "Mine/NOFO-File-PDF" }] : [] }));
    s3.on(DeleteObjectCommand).resolves({});
    s3.on(DeleteObjectsCommand).resolves({});
    ddb.on(DeleteItemCommand).resolves({});
    const res = await rename("Mine", "Renamed");
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).message).toBe("Renamed grant 'Mine' to 'Renamed'");
    const put = ddb.commandCalls(PutItemCommand)[0].args[0].input;
    expect(unmarshall(put.Item!).nofo_name).toBe("Renamed");
    expect(put.ConditionExpression).toBe("attribute_not_exists(nofo_name)");
    expect(unmarshall(ddb.commandCalls(DeleteItemCommand)[0].args[0].input.Key!)).toEqual({ nofo_name: "Mine" });
  });
});

describe("promoting a federal grant to a state copy", () => {
  const promote = async (nofoName: string) => (await load("nofo-promote-copy"))(post(as(["Admin"], "MA"), { nofoName }));

  it("refuses a grant that isn't published, copying nothing", async () => {
    for (const status of ["quarantined", "processing", undefined]) {
      rows["Held Grant"] = { nofo_name: "Held Grant", scope: "federal", status };
      const res = await promote("Held Grant");
      expect(res.statusCode).toBe(409);
    }
    expect(s3.commandCalls(CopyObjectCommand)).toHaveLength(0);
    expect(ddb.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it("copies an active or archived grant", async () => {
    for (const status of ["active", "archived"]) {
      rows[`${status} Grant`] = { nofo_name: `${status} Grant`, scope: "federal", status };
      const res = await promote(`${status} Grant`);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ newName: `${status} Grant (Massachusetts)`, state: "MA" });
    }
    expect(ddb.commandCalls(PutItemCommand)).toHaveLength(2);
  });

  it("writes the scoped row, listing the document's ETag, before copying anything", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    const order: string[] = [];
    ddb.on(PutItemCommand).callsFake(() => (order.push("row"), {}));
    s3.on(CopyObjectCommand).callsFake(({ Key }) => (order.push(`copy ${Key}`), {}));

    expect((await promote("Fed Grant")).statusCode).toBe(200);

    expect(order[0]).toBe("row");
    expect(order.length).toBeGreaterThan(1);
    const put = ddb.commandCalls(PutItemCommand)[0].args[0].input;
    expect(put.ConditionExpression).toBe("attribute_not_exists(nofo_name)");
    expect(unmarshall(put.Item!)).toMatchObject({
      nofo_name: "Fed Grant (Massachusetts)", scope: "state", state: "MA", status: "active",
      promoted_from: "Fed Grant", swap_document_etags: new Set(["abc123"]),
    });
    expect(ddb.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it("lists the copy's ETag in place of the source's right after copying it, when they differ", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    const order: string[] = [];
    s3.on(CopyObjectCommand).callsFake(({ Bucket, Key }) => {
      order.push(`copy ${Bucket}/${Key}`);
      return Key === "Fed Grant (Massachusetts)/NOFO-File-PDF" ? { CopyObjectResult: { ETag: '"def456"' } } : {};
    });
    ddb.on(UpdateItemCommand).callsFake(({ UpdateExpression }) => (order.push(UpdateExpression), {}));

    expect((await promote("Fed Grant")).statusCode).toBe(200);

    const doc = order.indexOf("copy nofos-bucket/Fed Grant (Massachusetts)/NOFO-File-PDF");
    expect(order.slice(doc + 1, doc + 3)).toEqual(["ADD swap_document_etags :etags", "DELETE swap_document_etags :etags"]);
    const [add, del] = ddb.commandCalls(UpdateItemCommand).map((c) => c.args[0].input.ExpressionAttributeValues);
    expect(add).toEqual({ ":etags": { SS: ["def456"] } });
    expect(del).toEqual({ ":etags": { SS: ["abc123"] } });
  });

  it("writes the copy's sidecar for its own name and state, and copies the document last", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    s3.on(ListObjectsV2Command, { Bucket: "nofos-bucket" }).resolves({
      Contents: [{ Key: "Fed Grant/NOFO-File-PDF" }, { Key: "Fed Grant/NOFO-File-PDF.metadata.json" }],
    });
    const sidecar = { metadataAttributes: { documentType: "NOFO", documentIdentifier: "Fed Grant", nofoName: "Fed Grant", scope: "federal", agency: "HHS" } };
    s3.on(GetObjectCommand, { Bucket: "nofos-bucket" }).resolves({ Body: { transformToString: async () => JSON.stringify(sidecar) } } as any);

    expect((await promote("Fed Grant")).statusCode).toBe(200);

    const grantCopies = s3.commandCalls(CopyObjectCommand).map((c) => c.args[0].input).filter((i) => i.Bucket === "nofos-bucket");
    expect(grantCopies.map((i) => i.Key)).toEqual(["Fed Grant (Massachusetts)/NOFO-File-PDF"]);
    const put = s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input).find((i) => i.Key === "Fed Grant (Massachusetts)/NOFO-File-PDF.metadata.json")!;
    expect(put.Bucket).toBe("nofos-bucket");
    expect(JSON.parse(String(put.Body))).toEqual({
      metadataAttributes: { documentType: "NOFO", documentIdentifier: "Fed Grant (Massachusetts)", nofoName: "Fed Grant (Massachusetts)", scope: "state", state: "MA", agency: "HHS" },
    });
  });

  it("lists a multipart source's MD5 before copying, since that is the ETag its copy gets", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    const md5 = createHash("md5").update("%PDF bytes").digest("hex");
    s3.on(HeadObjectCommand, { Key: "Fed Grant/NOFO-File-PDF" }).resolves({ ETag: '"abc123-3"' });
    s3.on(GetObjectCommand, { Bucket: "nofos-bucket", Key: "Fed Grant/NOFO-File-PDF" }).callsFake(() => ({ Body: Readable.from([Buffer.from("%PDF "), Buffer.from("bytes")]) }));
    s3.on(CopyObjectCommand, { Key: "Fed Grant (Massachusetts)/NOFO-File-PDF" }).resolves({ CopyObjectResult: { ETag: `"${md5}"` } });

    expect((await promote("Fed Grant")).statusCode).toBe(200);

    const put = ddb.commandCalls(PutItemCommand)[0].args[0].input;
    expect(unmarshall(put.Item!).swap_document_etags).toEqual(new Set(["abc123-3", md5]));
    const updates = ddb.commandCalls(UpdateItemCommand).map((c) => c.args[0].input);
    expect(updates.map((u) => [u.UpdateExpression, u.ExpressionAttributeValues])).toEqual([
      ["DELETE swap_document_etags :etags", { ":etags": { SS: ["abc123-3"] } }],
    ]);
  });

  it("writes a fresh sidecar for the copy when the source's can't be parsed", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    s3.on(ListObjectsV2Command, { Bucket: "nofos-bucket" }).resolves({
      Contents: [{ Key: "Fed Grant/NOFO-File-PDF" }, { Key: "Fed Grant/NOFO-File-PDF.metadata.json" }],
    });
    s3.on(GetObjectCommand, { Bucket: "nofos-bucket" }).resolves({ Body: { transformToString: async () => "" } } as any);

    expect((await promote("Fed Grant")).statusCode).toBe(200);

    const put = s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input).find((i) => i.Key === "Fed Grant (Massachusetts)/NOFO-File-PDF.metadata.json")!;
    expect(JSON.parse(String(put.Body))).toEqual({
      metadataAttributes: { documentType: "NOFO", bucket: "nofo", documentIdentifier: "Fed Grant (Massachusetts)", nofoName: "Fed Grant (Massachusetts)", scope: "state", state: "MA" },
    });
  });

  it("removes its row, then every file it wrote, when the copy fails, so the promote can be tried again", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    const order: string[] = [];
    s3.on(CopyObjectCommand).callsFake(({ Key }) => {
      if (Key === "Fed Grant (Massachusetts)/NOFO-File-PDF") throw new Error("SlowDown");
      return {};
    });
    s3.on(DeleteObjectsCommand).callsFake(({ Bucket }) => (order.push(`files ${Bucket}`), {}));
    ddb.on(DeleteItemCommand).callsFake(() => (order.push("row"), {}));

    expect((await promote("Fed Grant")).statusCode).toBe(500);

    expect(order).toEqual(["row", "files nofos-bucket"]);
    const removed = s3.commandCalls(DeleteObjectsCommand).map((c) => c.args[0].input.Delete!.Objects!.map((o) => o.Key));
    expect(removed).toEqual([["Fed Grant (Massachusetts)/summary.json", "Fed Grant (Massachusetts)/NOFO-File-PDF"]]);
    const del = ddb.commandCalls(DeleteItemCommand)[0].args[0].input;
    expect(unmarshall(del.Key!)).toEqual({ nofo_name: "Fed Grant (Massachusetts)" });
    expect(del.ConditionExpression).toBe("promoted_from = :source");
    expect(unmarshall(del.ExpressionAttributeValues!)).toEqual({ ":source": "Fed Grant" });
  });

  it("keeps the files when its row can't be removed, so the copy stays whole enough to use", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    s3.on(CopyObjectCommand, { Key: "Fed Grant (Massachusetts)/NOFO-File-PDF" }).rejects(new Error("SlowDown"));
    ddb.on(DeleteItemCommand).rejects(Object.assign(new Error("Throttled"), { name: "ThrottlingException" }));
    expect((await promote("Fed Grant")).statusCode).toBe(500);
    expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });

  it("leaves a key alone when its write was refused, so nothing it didn't write is removed", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    s3.on(CopyObjectCommand, { Key: "Fed Grant (Massachusetts)/NOFO-File-PDF" }).rejects(
      Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } })
    );
    ddb.on(DeleteItemCommand).resolves({});
    expect((await promote("Fed Grant")).statusCode).toBe(500);
    const removed = s3.commandCalls(DeleteObjectsCommand).flatMap((c) => c.args[0].input.Delete!.Objects!.map((o) => o.Key));
    expect(removed).toEqual(["Fed Grant (Massachusetts)/summary.json"]);
  });

  it("stops copying and rolls back while time remains, rather than being cut off by the timeout", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    ddb.on(DeleteItemCommand).resolves({});
    s3.on(DeleteObjectsCommand).resolves({});
    let remaining = 30_000;
    s3.on(CopyObjectCommand).callsFake(() => ((remaining -= 15_000), {}));
    const handler = await load("nofo-promote-copy");
    const res = await handler(post(as(["Admin"], "MA"), { nofoName: "Fed Grant" }), { getRemainingTimeInMillis: () => remaining });
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).message).toBe("The copy ran out of time. Try again.");
    expect(s3.commandCalls(CopyObjectCommand)).toHaveLength(2);
    expect(ddb.commandCalls(DeleteItemCommand)).toHaveLength(1);
    expect(s3.commandCalls(DeleteObjectsCommand).flatMap((c) => c.args[0].input.Delete!.Objects!.map((o) => o.Key))).toHaveLength(2);
  });

  it("logs files it couldn't remove after a failed copy", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    s3.on(CopyObjectCommand, { Key: "Fed Grant (Massachusetts)/NOFO-File-PDF" }).rejects(new Error("SlowDown"));
    s3.on(DeleteObjectsCommand).resolves({ Errors: [{ Key: "Fed Grant (Massachusetts)/summary.json", Code: "AccessDenied" }] });
    ddb.on(DeleteItemCommand).resolves({});
    expect((await promote("Fed Grant")).statusCode).toBe(500);
    expect(vi.mocked(console.error).mock.calls.some(([line]) => String(line).startsWith("Could not remove 1 file(s)"))).toBe(true);
  });

  it("copies the artifacts first, then the grant's files, the document, and the summary last", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    s3.on(ListObjectsV2Command).callsFake(({ Prefix }) => ({ Contents: ["summary.json", "raw-text.txt"].map((f) => ({ Key: `${Prefix}${f}` })) }));
    expect((await promote("Fed Grant")).statusCode).toBe(200);
    expect(s3.commandCalls(CopyObjectCommand).map((c) => `${c.args[0].input.Bucket}/${c.args[0].input.Key}`)).toEqual([
      "grant-artifacts/Fed Grant (Massachusetts)/raw-text.txt",
      "nofos-bucket/Fed Grant (Massachusetts)/summary.json",
      "nofos-bucket/Fed Grant (Massachusetts)/raw-text.txt",
      "nofos-bucket/Fed Grant (Massachusetts)/NOFO-File-PDF",
      "grant-artifacts/Fed Grant (Massachusetts)/summary.json",
    ]);
  });

  it("leaves out the files of an old grant whose name nests under this one", async () => {
    rows["A"] = { nofo_name: "A", scope: "federal", status: "active" };
    s3.on(ListObjectsV2Command).callsFake(({ Prefix }) => ({
      Contents: ["NOFO-File-PDF", "NOFO-File-PDF.metadata.json", "summary.json", "B/NOFO-File-PDF", "B/NOFO-File-PDF.metadata.json", "B/summary.json"]
        .map((f) => ({ Key: `${Prefix}${f}` })),
    }));
    s3.on(GetObjectCommand, { Bucket: "nofos-bucket" }).resolves({ Body: { transformToString: async () => "{}" } } as any);

    expect((await promote("A")).statusCode).toBe(200);

    const written = [
      ...s3.commandCalls(CopyObjectCommand).map((c) => c.args[0].input),
      ...s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input),
    ].map((i) => `${i.Bucket}/${i.Key}`);
    expect(written.filter((k) => k.includes("/B/"))).toEqual([]);
    expect(written).toContain("nofos-bucket/A (Massachusetts)/NOFO-File-PDF.metadata.json");
    expect(s3.commandCalls(GetObjectCommand).map((c) => c.args[0].input.Key)).not.toContain("A/B/NOFO-File-PDF.metadata.json");
  });

  it("copies nothing when the copy's row appears first, or the grant has no document", async () => {
    rows["Fed Grant"] = { nofo_name: "Fed Grant", scope: "federal", status: "active" };
    ddb.on(PutItemCommand).rejects(Object.assign(new Error("exists"), { name: "ConditionalCheckFailedException" }));
    expect((await promote("Fed Grant")).statusCode).toBe(409);

    ddb.on(PutItemCommand).resolves({});
    s3.on(HeadObjectCommand).rejects(notFound());
    expect((await promote("Fed Grant")).statusCode).toBe(404);
    expect(ddb.commandCalls(PutItemCommand)).toHaveLength(1);
    expect(s3.commandCalls(CopyObjectCommand)).toHaveLength(0);
  });

  it("copies to the new name as written, with each source key encoded", async () => {
    const name = "R&D? #1 + $& 50%";
    rows[name] = { nofo_name: name, scope: "federal", status: "active" };
    expect((await promote(name)).statusCode).toBe(200);
    const grantCopy = s3.commandCalls(CopyObjectCommand).map((c) => c.args[0].input).find((i) => i.Bucket === "nofos-bucket");
    expect(grantCopy).toEqual({
      Bucket: "nofos-bucket",
      CopySource: "nofos-bucket/R%26D%3F%20%231%20%2B%20%24%26%2050%25/summary.json",
      Key: `${name} (Massachusetts)/summary.json`,
    });
  });
});
