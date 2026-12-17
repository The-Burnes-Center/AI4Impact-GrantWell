import { Readable } from "node:stream";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient, QueryCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { beforeEach, expect, it, vi } from "vitest";

const ddb = mockClient(DynamoDBClient);
const s3 = mockClient(S3Client);

const ENV = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "example",
  BUCKET: "nofos-bucket",
  ARTIFACTS_BUCKET: "grant-artifacts",
  NOFO_METADATA_TABLE_NAME: "nofos",
};

beforeEach(() => {
  ddb.reset();
  s3.reset();
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.resetModules();
  ddb.on(UpdateItemCommand).resolves({});
  s3.on(GetObjectCommand).callsFake(() => ({ Body: Readable.from([Buffer.from("{}")]) }));
  s3.on(PutObjectCommand).resolves({});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

it("archives an expired grant but never a rolling one, whatever its date says", async () => {
  const past = "2020-01-31";
  ddb.on(QueryCommand).resolves({
    Items: [
      { nofo_name: "Rolling string", status: "active", expiration_date: past, is_rolling: "true" },
      { nofo_name: "Rolling boolean", status: "active", expiration_date: past, is_rolling: true },
      { nofo_name: "Closed", status: "active", expiration_date: past, is_rolling: "false" },
    ].map((row) => marshall(row)),
  });

  const { handler } = await import("../../lib/chatbot-api/functions/landing-page/auto-archive-expired-nofos/index.mjs");
  const res = await handler({});

  const archived = ddb.commandCalls(UpdateItemCommand).map((c) => unmarshall(c.args[0].input.Key!).nofo_name);
  expect(archived).toEqual(["Closed"]);
  expect(JSON.parse(res.body).stats).toMatchObject({ archived: 1, skippedRolling: 2 });
});
