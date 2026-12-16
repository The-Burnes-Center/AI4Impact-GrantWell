import { Readable } from "node:stream";
import { mockClient } from "aws-sdk-client-mock";
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { noSuchKey } from "./handler-harness";
import {
  copyArtifacts,
  copyFolder,
  copySource,
  deleteArtifacts,
  getArtifact,
  loadGrantSource,
  putArtifact,
  readArtifactText,
} from "grantwell-shared";

const s3 = mockClient(S3Client);
const client = new S3Client({ region: "us-east-1" });

const body = (text: string) => ({ Body: Readable.from([Buffer.from(text)]) }) as any;
const buckets = () => s3.commandCalls(GetObjectCommand).map((c) => c.args[0].input.Bucket);

beforeEach(() => {
  s3.reset();
  vi.stubEnv("ARTIFACTS_BUCKET", "grant-artifacts");
  vi.stubEnv("BUCKET", "nofos");
});

describe("reading a grant's derived files", () => {
  it("reads from the artifacts bucket when the file is there", async () => {
    s3.on(GetObjectCommand, { Bucket: "grant-artifacts" }).resolves(body("new"));

    expect(await readArtifactText(client, "G/raw-text.txt")).toBe("new");
    expect(buckets()).toEqual(["grant-artifacts"]);
  });

  it("falls back to the grant bucket for a file written before the move", async () => {
    s3.on(GetObjectCommand, { Bucket: "grant-artifacts" }).rejects(noSuchKey());
    s3.on(GetObjectCommand, { Bucket: "nofos" }).resolves(body("old"));

    expect(await readArtifactText(client, "G/summary.json")).toBe("old");
    expect(buckets()).toEqual(["grant-artifacts", "nofos"]);
  });

  it("uses the bucket the caller names as the fallback", async () => {
    s3.on(GetObjectCommand, { Bucket: "grant-artifacts" }).rejects(noSuchKey());
    s3.on(GetObjectCommand, { Bucket: "event-bucket" }).resolves(body("old"));

    expect(await readArtifactText(client, "G/raw-text.txt", "event-bucket")).toBe("old");
  });

  it("does not fall back on an error other than a missing file", async () => {
    s3.on(GetObjectCommand, { Bucket: "grant-artifacts" }).rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));

    await expect(getArtifact(client, "G/summary.json")).rejects.toThrow("denied");
    expect(buckets()).toEqual(["grant-artifacts"]);
  });

  it("reports a file missing from both buckets as missing", async () => {
    s3.on(GetObjectCommand).rejects(noSuchKey());

    await expect(getArtifact(client, "G/questions.json")).rejects.toMatchObject({ name: "NoSuchKey" });
  });

  it("fails loudly when the function was deployed without the bucket", async () => {
    vi.stubEnv("ARTIFACTS_BUCKET", "");

    await expect(getArtifact(client, "G/summary.json")).rejects.toThrow(/ARTIFACTS_BUCKET/);
  });
});

describe("writing a grant's derived files", () => {
  it("writes only to the artifacts bucket", async () => {
    s3.on(PutObjectCommand).resolves({});

    await putArtifact(client, "G/summary.json", "{}", "application/json");

    expect(s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input)).toEqual([
      { Bucket: "grant-artifacts", Key: "G/summary.json", Body: "{}", ContentType: "application/json" },
    ]);
  });
});

describe("moving a grant's derived files", () => {
  it("copies every file under the grant to the new name", async () => {
    s3.on(ListObjectsV2Command, { ContinuationToken: undefined })
      .resolves({ Contents: [{ Key: "Old/summary.json" }], IsTruncated: true, NextContinuationToken: "t" });
    s3.on(ListObjectsV2Command, { ContinuationToken: "t" }).resolves({ Contents: [{ Key: "Old/questions.json" }] });
    s3.on(CopyObjectCommand).resolves({});

    expect(await copyArtifacts(client, "Old", "New (Massachusetts)")).toBe(2);
    expect(s3.commandCalls(ListObjectsV2Command)[0].args[0].input).toMatchObject({ Bucket: "grant-artifacts", Prefix: "Old/" });
    expect(s3.commandCalls(CopyObjectCommand).map((c) => c.args[0].input)).toEqual([
      { Bucket: "grant-artifacts", CopySource: "grant-artifacts/Old/summary.json", Key: "New (Massachusetts)/summary.json" },
      { Bucket: "grant-artifacts", CopySource: "grant-artifacts/Old/questions.json", Key: "New (Massachusetts)/questions.json" },
    ]);
  });

  it("encodes a grant name's special characters in the copy source", () => {
    expect(copySource("b", "AI & Tech: 100% #1?/summary.json")).toBe("b/AI%20%26%20Tech%3A%20100%25%20%231%3F/summary.json");
  });

  it("deletes every file under the grant, in batches S3 accepts", async () => {
    const keys = Array.from({ length: 1001 }, (_, i) => ({ Key: `G/f${i}` }));
    s3.on(ListObjectsV2Command).resolves({ Contents: keys });
    s3.on(DeleteObjectsCommand).resolves({});

    expect(await deleteArtifacts(client, "G")).toBe(1001);
    const batches = s3.commandCalls(DeleteObjectsCommand).map((c) => c.args[0].input);
    expect(batches.map((b) => [b.Bucket, b.Delete!.Objects!.length])).toEqual([["grant-artifacts", 1000], ["grant-artifacts", 1]]);
  });

  it("deletes nothing for a grant with no derived files", async () => {
    s3.on(ListObjectsV2Command).resolves({});

    expect(await deleteArtifacts(client, "G")).toBe(0);
    expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });
});

describe("copying a grant's folder", () => {
  it("copies each key under the new name, $ patterns included, and returns the source keys", async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "Old/NOFO-File-PDF" }, { Key: "Old/a b?.json" }] });
    s3.on(CopyObjectCommand).resolves({});

    expect(await copyFolder(client, "nofos", "Old", "New $& Grant")).toEqual(["Old/NOFO-File-PDF", "Old/a b?.json"]);
    expect(s3.commandCalls(CopyObjectCommand).map((c) => c.args[0].input)).toEqual([
      { Bucket: "nofos", CopySource: "nofos/Old/NOFO-File-PDF", Key: "New $& Grant/NOFO-File-PDF" },
      { Bucket: "nofos", CopySource: "nofos/Old/a%20b%3F.json", Key: "New $& Grant/a b?.json" },
    ]);
  });

  it("refuses a shared folder before listing anything", async () => {
    await expect(copyFolder(client, "nofos", "Old", "_pending")).rejects.toThrow(/grant folder/);
    expect(s3.commandCalls(ListObjectsV2Command)).toHaveLength(0);
  });
});

describe("loading what a model reads for a grant", () => {
  const text = (t: string) => ({ Body: { transformToString: async () => t } }) as any;
  const keys = () => s3.commandCalls(GetObjectCommand).map((c) => `${c.args[0].input.Bucket}/${c.args[0].input.Key}`);

  it("reads the extracted text within the budget", async () => {
    s3.on(GetObjectCommand, { Bucket: "grant-artifacts", Key: "G/raw-text.txt" }).resolves(text("full text"));
    expect(await loadGrantSource(client, "G", { maxChars: 100 })).toEqual({
      kind: "fullText", text: "full text", key: "G/raw-text.txt", bucket: "grant-artifacts", textChars: 9,
    });
  });

  it("reads the summary when the text is over the budget, and says how long the text was", async () => {
    s3.on(GetObjectCommand, { Key: "G/raw-text.txt" }).resolves(text("x".repeat(50)));
    s3.on(GetObjectCommand, { Key: "G/summary.json" }).resolves(text('{"a":1}'));
    expect(await loadGrantSource(client, "G", { maxChars: 10 })).toMatchObject({ kind: "summary", text: '{"a":1}', textChars: 50 });
  });

  it("reads a missing or empty file from the grant bucket, and gives null when neither has text", async () => {
    s3.on(GetObjectCommand, { Bucket: "grant-artifacts", Key: "G/raw-text.txt" }).resolves(text("  "));
    s3.on(GetObjectCommand, { Bucket: "nofos", Key: "G/raw-text.txt" }).resolves(text("old text"));
    expect(await loadGrantSource(client, "G", { maxChars: 100 })).toMatchObject({ kind: "fullText", bucket: "nofos" });
    s3.reset();
    s3.on(GetObjectCommand).rejects(noSuchKey());
    expect(await loadGrantSource(client, "G", { maxChars: 100 })).toBeNull();
    expect(keys()).toEqual(["grant-artifacts/G/raw-text.txt", "nofos/G/raw-text.txt", "grant-artifacts/G/summary.json", "nofos/G/summary.json"]);
  });

  it("throws a failed read, or with failSoft logs it and reads the summary", async () => {
    s3.on(GetObjectCommand, { Key: "G/raw-text.txt" }).rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));
    s3.on(GetObjectCommand, { Key: "G/summary.json" }).resolves(text("{}"));
    await expect(loadGrantSource(client, "G", { maxChars: 100 })).rejects.toThrow("denied");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await loadGrantSource(client, "G", { maxChars: 100, failSoft: true })).toMatchObject({ kind: "summary", textChars: 0 });
    expect(warn).toHaveBeenCalledWith("Could not read G/raw-text.txt:", "AccessDenied");
  });
});
