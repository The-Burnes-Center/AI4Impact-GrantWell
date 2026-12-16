import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ddb = mockClient(DynamoDBClient);

async function load() {
  vi.unstubAllEnvs();
  vi.stubEnv("NOFO_STATE_OVERLAY_TABLE_NAME", "overlays");
  vi.stubEnv("NOFO_METADATA_TABLE_NAME", "nofos");
  vi.stubEnv("SUPPORTED_STATES", JSON.stringify([{ code: "CO", name: "Colorado" }, { code: "MA", name: "Massachusetts" }]));
  vi.resetModules();
  return (await import("../../lib/chatbot-api/functions/landing-page/nofo-state-overlay/index.mjs")).handler;
}

const developer = { "custom:role": '["Developer"]', "custom:state": "" };
const event = (method: string, query: Record<string, string>, body?: unknown) => ({
  requestContext: { http: { method }, authorizer: { jwt: { claims: developer } } },
  queryStringParameters: query,
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

beforeEach(() => {
  ddb.reset();
  ddb.on(GetItemCommand).callsFake((input) => {
    if (input.TableName === "nofos") return { Item: marshall({ nofo_name: unmarshall(input.Key).nofo_name, scope: "federal" }) };
    return {};
  });
  ddb.on(UpdateItemCommand).resolves({});
});

describe("state guidance target state", () => {
  it("reads and writes a supported ?state=, normalized", async () => {
    const handler = await load();
    const get = await handler(event("GET", { nofoName: "Grant A", state: " ma " }));
    expect(get.statusCode).toBe(200);
    expect(JSON.parse(get.body).state).toBe("MA");

    const put = await handler(event("PUT", { state: "CO" }, { nofoName: "Grant A", note: "Apply early." }));
    expect(put.statusCode).toBe(200);
    expect(unmarshall(ddb.commandCalls(UpdateItemCommand)[0].args[0].input.Key!)).toEqual({ nofo_name: "Grant A", state: "CO" });
  });

  it.each(["RI", "XX", "Massachusetts", "MA'; --"])("refuses unsupported state %j without touching the table", async (state) => {
    const handler = await load();
    const res = await handler(event("PUT", { state }, { nofoName: "Grant A", note: "Apply early." }));
    expect(res.statusCode).toBe(400);
    expect(ddb.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });
});
