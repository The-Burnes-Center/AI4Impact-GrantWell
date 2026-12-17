import { Readable } from "node:stream";
import { mockClient } from "aws-sdk-client-mock";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetDocumentTextDetectionCommand, StartDocumentTextDetectionCommand, TextractClient } from "@aws-sdk/client-textract";
import { marshall } from "@aws-sdk/util-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE_ENV, stubEnv } from "./handler-harness";

// The Lambda runtime provides lib-storage and this package doesn't install it.
vi.mock("@aws-sdk/lib-storage", () => ({
  Upload: class {
    async done() {}
  },
}));

const bedrock = mockClient(BedrockRuntimeClient);
const ddb = mockClient(DynamoDBClient);
const s3 = mockClient(S3Client);
const textractClient = mockClient(TextractClient);
const lambda = mockClient(LambdaClient);
/** The model behind every InvokeModel call, given the parsed request body. */
const model = vi.fn();
/** Textract, given each command's name and input. */
const textract = vi.fn();
const puts = () => s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input);

stubEnv({ ...BASE_ENV, SONNET_MODEL_ID: "sonnet", ARTIFACTS_BUCKET: "grant-artifacts", NOFO_METADATA_TABLE_NAME: "nofos" });
const fns = "../../lib/chatbot-api/functions/nofo-pipeline";
const { handler: extractText, MAX_TEXTRACT_WAIT_MS } = await import(`${fns}/extract-text/index.mjs`);
const { joinLines } = await import(`${fns}/extract-text/page-map.mjs`);
const { handler: extract } = await import(`${fns}/extract-and-analyze/index.mjs`);
const { handler: validate } = await import(`${fns}/content-check/index.mjs`);
const { handler: publish } = await import(`${fns}/publish/index.mjs`);
const { itemsHash, requirementItems } = await import(`${fns}/shared/cite.mjs`);

const entry = (item: string) => [{ item, description: `${item} details` }];
const summaryFor = (name: string) => ({
  EligibilityCriteria: entry(`${name} eligibility`),
  RequiredDocuments: entry(`${name} budget`),
  ProjectNarrativeSections: entry(`${name} need`),
  KeyDeadlines: entry(`${name} due date`),
});
const jsonReply = (data: object) => ({
  body: new TextEncoder().encode(
    JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(data) }] })
  ),
});
const refusal = () => ({
  body: new TextEncoder().encode(JSON.stringify({ stop_reason: "refusal", stop_details: { category: "x" }, content: [] })),
});
const awsError = (name: string, status: number) =>
  Object.assign(new Error(`${name} from Bedrock`), { name, $metadata: { httpStatusCode: status } });

// 200K chars split at 80K/75K steps: chunk 1 = 0–80K, chunk 2 = 75K–155K, chunk 3 = 150K–200K.
const MARKERS = ["PARTONE", "PARTTWO", "PARTTHREE"];
const LONG_TEXT = (() => {
  const text = "x".repeat(200_000).split("");
  for (const [marker, at] of [["PARTONE", 100], ["PARTTWO", 100_000], ["PARTTHREE", 170_000]] as const) {
    text.splice(at, marker.length, ...marker);
  }
  return text.join("");
})();
const chunkOf = (body: any) => MARKERS.findIndex((m) => body.messages[0].content.includes(m)) + 1;
const callsFor = (chunk: number) => model.mock.calls.filter(([body]) => chunkOf(body) === chunk).length;

function serveText(text: string) {
  s3.on(GetObjectCommand).callsFake(() => ({ Body: Readable.from([Buffer.from(text)]) }));
}

/** Each chunk answers with its own summary unless `fail(chunk, attempt)` returns a failure. */
function bedrockByChunk(fail: (chunk: number, attempt: number) => Error | "refusal" | null) {
  const attempts = new Map<number, number>();
  model.mockImplementation(async (body: any) => {
    const chunk = chunkOf(body);
    const attempt = (attempts.get(chunk) ?? 0) + 1;
    attempts.set(chunk, attempt);
    const failure = fail(chunk, attempt);
    if (failure === "refusal") return refusal();
    if (failure) throw failure;
    return jsonReply(summaryFor(MARKERS[chunk - 1]));
  });
}

async function settle<T>(promise: Promise<T>) {
  const result = promise.then(
    (value) => ({ value, error: null as any }),
    (error) => ({ value: null as any, error })
  );
  await vi.runAllTimersAsync();
  return result;
}

const event = { s3Bucket: "b", rawTextKey: "G/raw-text.txt", nofoName: "G" };
const items = (summary: any) => summary.EligibilityCriteria.map((e: any) => e.item);

beforeEach(() => {
  vi.useFakeTimers();
  for (const m of [bedrock, ddb, s3, textractClient, lambda]) m.reset();
  model.mockReset();
  textract.mockReset();
  bedrock.on(InvokeModelCommand).callsFake(async (input) => model(JSON.parse(input.body as string)));
  textractClient.on(StartDocumentTextDetectionCommand).callsFake(async (input) => textract("StartDocumentTextDetectionCommand", input));
  textractClient.on(GetDocumentTextDetectionCommand).callsFake(async (input) => textract("GetDocumentTextDetectionCommand", input));
  ddb.onAnyCommand().resolves({});
  s3.onAnyCommand().resolves({});
  lambda.onAnyCommand().resolves({});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("extract-text Textract poll", () => {
  const pdfEvent = { s3Bucket: "b", documentKey: "G/NOFO-File-PDF", nofoName: "G" };
  const polls = () => textract.mock.calls.filter(([name]) => name === "GetDocumentTextDetectionCommand").length;

  it("gives up with a named error before the 15-minute Lambda limit", async () => {
    textract.mockImplementation(async (name: string) =>
      name === "StartDocumentTextDetectionCommand" ? { JobId: "job-1" } : { JobStatus: "IN_PROGRESS" }
    );
    const started = Date.now();

    const { error } = await settle(extractText(pdfEvent));

    expect(error.name).toBe("TextractTimeoutError");
    expect(error.message).toMatch(/within 13 minutes \(Textract job job-1\)/);
    expect(MAX_TEXTRACT_WAIT_MS).toBe(13 * 60 * 1000);
    expect(Date.now() - started).toBeLessThanOrEqual(MAX_TEXTRACT_WAIT_MS);
    expect(polls()).toBe(MAX_TEXTRACT_WAIT_MS / 5000);
  });

  it("still returns text from a job that finishes inside the cap", async () => {
    let poll = 0;
    textract.mockImplementation(async (name: string, input: any) => {
      if (name === "StartDocumentTextDetectionCommand") return { JobId: "job-2" };
      if (input.NextToken === undefined) return { JobStatus: ++poll < 140 ? "IN_PROGRESS" : "SUCCEEDED" };
      return { Blocks: [{ BlockType: "LINE", Text: "grant funding eligibility applicant ".repeat(30) }] };
    });

    const { value, error } = await settle(extractText(pdfEvent));

    expect(error).toBeNull();
    expect(value.documentLength).toBeGreaterThan(500);
  });
});

describe("extract-text page map", () => {
  it("records where each page starts in the joined text", () => {
    const lines = [
      { Text: "Title", Page: 1 },
      { Text: "Intro", Page: 1 },
      { Text: "Due March 1", Page: 3 },
    ];
    const { text, pageStarts } = joinLines(lines);
    expect(text).toBe("Title\nIntro\nDue March 1");
    expect(pageStarts).toEqual([0, 12, 12]);
    expect(text.slice(pageStarts[2])).toBe("Due March 1");
  });

  it("saves the map beside raw-text.txt for a PDF", async () => {
    let call = 0;
    textract.mockImplementation(async (name: string) => {
      if (name === "StartDocumentTextDetectionCommand") return { JobId: "job-3" };
      call += 1;
      if (call === 1) return { JobStatus: "SUCCEEDED" };
      return {
        Blocks: [
          { BlockType: "PAGE", Page: 1 },
          { BlockType: "LINE", Text: "grant funding eligibility applicant ".repeat(10), Page: 1 },
          { BlockType: "LINE", Text: "award deadline program ".repeat(10), Page: 2 },
        ],
      };
    });

    const { error } = await settle(extractText({ s3Bucket: "b", documentKey: "G/NOFO-File-PDF", nofoName: "G" }));

    expect(error).toBeNull();
    const put = puts().find((input) => input.Key === "G/raw-text-pages.json");
    expect(put).toBeDefined();
    const map = JSON.parse(put!.Body as string);
    const first = "grant funding eligibility applicant ".repeat(10);
    expect(map).toEqual({ chars: first.length + 1 + "award deadline program ".repeat(10).length, pageStarts: [0, first.length + 1] });
  });
});

describe("extract-and-analyze chunk failures", () => {
  it("retries a chunk that hits a 5xx and merges every chunk", async () => {
    serveText(LONG_TEXT);
    bedrockByChunk((chunk, attempt) => (chunk === 2 && attempt === 1 ? awsError("InternalServerException", 500) : null));

    const { value, error } = await settle(extract(event));

    expect(error).toBeNull();
    expect(callsFor(2)).toBe(2);
    expect(value.failedChunks).toBeUndefined();
    expect(items(value.mergedSummary)).toEqual(["PARTONE eligibility", "PARTTWO eligibility", "PARTTHREE eligibility"]);
  });

  it("stops retrying after three attempts and keeps the other chunks", async () => {
    serveText(LONG_TEXT);
    bedrockByChunk((chunk) => (chunk === 3 ? awsError("InternalServerException", 500) : null));

    const { value, error } = await settle(extract(event));

    expect(error).toBeNull();
    expect(callsFor(3)).toBe(3);
    expect(items(value.mergedSummary)).toEqual(["PARTONE eligibility", "PARTTWO eligibility"]);
    expect(value.failedChunks).toEqual([
      { part: 3, of: 3, startPercent: 75, endPercent: 100, error: "InternalServerException: InternalServerException from Bedrock" },
    ]);
  });

  it("does not retry an error that would fail again", async () => {
    serveText(LONG_TEXT);
    bedrockByChunk((chunk) => (chunk === 2 ? "refusal" : null));

    const { value } = await settle(extract(event));

    expect(callsFor(2)).toBe(1);
    expect(value.failedChunks.map((c: any) => c.part)).toEqual([2]);
    expect(value.failedChunks[0]).toMatchObject({ startPercent: 37, endPercent: 78 });
  });

  it("does not start a retry the Lambda has no time left to finish", async () => {
    serveText(LONG_TEXT);
    bedrockByChunk((chunk) => (chunk === 1 ? awsError("InternalServerException", 500) : null));

    const { value } = await settle(extract(event, { getRemainingTimeInMillis: () => 4 * 60 * 1000 }));

    expect(callsFor(1)).toBe(1);
    expect(value.failedChunks.map((c: any) => c.part)).toEqual([1]);
  });

  it("fails the grant with the original error when every chunk fails", async () => {
    serveText(LONG_TEXT);
    bedrockByChunk(() => awsError("ThrottlingException", 429));

    const { error } = await settle(extract(event));

    expect(error.name).toBe("ThrottlingException");
  });

  it("fails a short document whose single chunk fails", async () => {
    serveText("A short grant document.");
    model.mockImplementation(async () => refusal());

    const { error } = await settle(extract(event));

    expect(error.name).toBe("BedrockRefusalError");
    expect(model).toHaveBeenCalledTimes(1);
  });
});

describe("partial grants in review", () => {
  const QUESTIONS = { totalQuestions: 1, questions: [{ id: 1, question: "Describe your need." }] };
  const failedChunks = [{ part: 2, of: 3, startPercent: 37, endPercent: 78, error: "BedrockRefusalError: x" }];

  it("holds a grant with an unread part for review and names the part", async () => {
    const out = await validate({ nofoName: "G", mergedSummary: summaryFor("A"), questionsData: QUESTIONS, failedChunks });

    expect(out.validationResult.overallVerdict).toBe("NEEDS_REVIEW");
    expect(out.adminGuidance).toMatchObject({ reason: "partial_document", severity: "warning", canApprove: true, missingCategories: [] });
    expect(out.adminGuidance.missingParts).toBe(
      "The grant text could not be read in part 2 of 3 (about 37%–78% of the way through), so requirements from there may be missing."
    );
  });

  it("holds a grant with missing sections and an unread part for review", async () => {
    const mergedSummary = { ...summaryFor("A"), KeyDeadlines: [] };
    const out = await validate({ nofoName: "G", mergedSummary, questionsData: QUESTIONS, failedChunks });

    expect(out.validationResult.overallVerdict).toBe("NEEDS_REVIEW");
  });

  it("names the unread part in the guidance of a grant held for review", async () => {
    const mergedSummary = { ...summaryFor("A"), RequiredDocuments: [], ProjectNarrativeSections: [], KeyDeadlines: [] };
    const out = await validate({ nofoName: "G", mergedSummary, questionsData: QUESTIONS, failedChunks });

    expect(out.validationResult.overallVerdict).toBe("NEEDS_REVIEW");
    expect(out.adminGuidance.reason).toBe("mostly_empty");
    expect(out.adminGuidance.message).toMatch(/^The grant text could not be read in part 2 of 3/);
  });

  it("leaves grants with every part read unflagged", async () => {
    const out = await validate({ nofoName: "G", mergedSummary: summaryFor("A"), questionsData: QUESTIONS });
    expect(out.adminGuidance).toBeNull();
  });
});

describe("publish and the review approval record", () => {
  const QUESTIONS = { totalQuestions: 1, questions: [{ id: 1, question: "Describe your need." }] };
  const publishEvent = { nofoName: "G", s3Bucket: "b", documentKey: "G/NOFO-File-PDF", mergedSummary: summaryFor("A"), questionsData: QUESTIONS };
  const citationPuts = () => puts().filter((input) => input.Key === "G/requirements-citations.json");

  beforeEach(() => {
    ddb.on(GetItemCommand).resolves({ Item: marshall({ nofo_name: "G", scope: "federal" }) });
  });

  it("publishes a grant that passed every check, with no approval record", async () => {
    const out = await publish(publishEvent);
    expect(out).toMatchObject({ published: true });
    expect(citationPuts()).toHaveLength(0);
  });

  it("records an admin approval against the items it publishes, keeping the saved quotes", async () => {
    s3.on(GetObjectCommand).callsFake((input) =>
      input.Key === "G/requirements-citations.json"
        ? { Body: Readable.from([Buffer.from(JSON.stringify({ version: 1, itemsHash: "h", items: { k: [{ quote: "q" }] } }))]) }
        : {}
    );
    const corrections = { EligibilityCriteria: [{ item: "Cities", description: "Cities may apply." }] };
    await publish({ ...publishEvent, corrections, reviewApproval: { reviewId: "r1", by: "admin@example.com", at: "2026-11-04T12:00:00Z" } });

    const [put] = citationPuts();
    const saved = JSON.parse(put.Body as string);
    expect(saved.items).toEqual({ k: [{ quote: "q" }] });
    expect(saved.approval).toEqual({
      at: "2026-11-04T12:00:00Z",
      by: "admin@example.com",
      reviewId: "r1",
      itemsHash: itemsHash(requirementItems({ ...summaryFor("A"), ...corrections })),
      applicationDeadline: null,
    });
  });
});
