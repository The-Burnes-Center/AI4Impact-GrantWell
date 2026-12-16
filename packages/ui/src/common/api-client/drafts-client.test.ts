import { describe, expect, it, vi } from "vitest";
import { json, stubFetch } from "../../test/fetch-routes";
import { testConfig } from "../../test/render";
import { DraftsClient, InputTooLongError, NoMaterialError } from "./drafts-client";
import { AccessDeniedError } from "./request";
import { ACCESS_DENIED_EVENT } from "../access-denied";

const DOCX = "POST /generate-docx";
const PDF = "POST /generate-pdf";
const client = () => new DraftsClient(testConfig);
const draft = { title: "Application", sections: { Summary: "Text" } };

describe("DraftsClient exports", () => {
  it("asks for contact details on the cover only when told to", async () => {
    const net = stubFetch({
      [DOCX]: () => new Response("docx", { status: 200 }),
      [PDF]: () => json({ jobId: "job-1" }, 202),
    });

    await client().generateDOCX(draft);
    await client().generateDOCX({ ...draft, includeContactDetails: true });
    await client().startPdfExport(draft);
    await client().startPdfExport({ ...draft, includeContactDetails: true });

    expect(net.to(DOCX).map((r) => (r.body as { includeContactDetails: boolean }).includeContactDetails)).toEqual([false, true]);
    expect(net.to(PDF).map((r) => (r.body as { includeContactDetails: boolean }).includeContactDetails)).toEqual([false, true]);
  });

  it("names the grant, so the download is recorded against it", async () => {
    const net = stubFetch({
      [DOCX]: () => new Response("docx", { status: 200 }),
      [PDF]: () => json({ jobId: "job-1" }, 202),
    });
    await client().generateDOCX({ ...draft, documentIdentifier: "Bridge Grant" });
    await client().startPdfExport({ ...draft, documentIdentifier: "Bridge Grant" });
    for (const route of [DOCX, PDF]) {
      expect((net.last(route).body as { draftData: { documentIdentifier?: string } }).draftData.documentIdentifier).toBe("Bridge Grant");
    }
  });
});

const DRAFT = "POST /user-draft";

describe("DraftsClient requests name no user", () => {
  it.each<[string, () => Promise<unknown>, Response]>([
    ["getDraft", () => client().getDraft({ sessionId: "s1" }), json({ title: "A" })],
    ["getDrafts", () => client().getDrafts("Grant A"), json([])],
    ["deleteDraft", () => client().deleteDraft("s1"), json({ deleted: true })],
    ["createDraft", () => client().createDraft({ sessionId: "s1", title: "A", documentIdentifier: "Grant A" }), json({})],
    ["updateDraft", () => client().updateDraft({ sessionId: "s1", title: "A", documentIdentifier: "Grant A" }), json({})],
  ])("%s sends no user_id; the server reads the caller from the token", async (_name, call, reply) => {
    const net = stubFetch({ [DRAFT]: reply });
    await call();
    expect(net.last(DRAFT).body).not.toHaveProperty("user_id");
  });
});

describe("DraftsClient.getDrafts", () => {
  it("maps the listed drafts", async () => {
    stubFetch({ [DRAFT]: json([{ sessionId: "s1", title: "A", documentIdentifier: "Grant A", status: "questionnaire", lastModified: "2026-12-15" }]) });
    await expect(client().getDrafts()).resolves.toEqual([
      { sessionId: "s1", title: "A", documentIdentifier: "Grant A", status: "questionnaire", lastModified: "2026-12-15" },
    ]);
  });

  it("rejects a response that is not a list", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch({ [DRAFT]: json({ body: "[]" }) });
    await expect(client().getDrafts()).rejects.toThrow("expected a list of drafts");
  });
});

const START = "POST /draft-generation";

describe("DraftsClient.startDraftGeneration", () => {
  it("sends the additional information and each answer with its question", async () => {
    const net = stubFetch({ [START]: json({ jobId: "job-1" }) });
    const jobId = await new DraftsClient(testConfig).startDraftGeneration({
      query: "Generate all sections",
      documentIdentifier: "Grant A",
      questionnaire: { question_1: "Rural seniors" },
      questionnaireAnswers: [{ question: "Who will the project serve?", answer: "Rural seniors" }],
      questions: [{ number: 1, question: "Who will the project serve?" }, { number: 2, question: "What will it cost?" }],
      additionalInfo: "We partner with the council on aging.",
      sessionId: "s1",
      documentKeys: ["user-1/documents/plan.pdf"],
    });
    expect(jobId).toBe("job-1");
    expect(net.last(START).body).toEqual({
      query: "Generate all sections",
      documentIdentifier: "Grant A",
      projectBasics: {},
      questionnaire: { question_1: "Rural seniors" },
      questionnaireAnswers: [{ question: "Who will the project serve?", answer: "Rural seniors" }],
      questions: [{ number: 1, question: "Who will the project serve?" }, { number: 2, question: "What will it cost?" }],
      additionalInfo: "We partner with the council on aging.",
      sessionId: "s1",
      documentKeys: ["user-1/documents/plan.pdf"],
    });
  });

  it("sends no selection as null, so an application from before the library keeps its old folder", async () => {
    const net = stubFetch({ [START]: json({ jobId: "job-1" }) });
    await new DraftsClient(testConfig).startDraftGeneration({ query: "q", documentIdentifier: "Grant A", sessionId: "s1" });
    expect((net.last(START).body as Record<string, unknown>).documentKeys).toBeNull();
  });

  it("carries the API's message when additional information or an answer is too long", async () => {
    const message = "Additional information can be up to 10,000 characters.";
    stubFetch({ [START]: json({ error: "INPUT_TOO_LONG", message }, 400) });
    const started = new DraftsClient(testConfig).startDraftGeneration({
      query: "q",
      documentIdentifier: "Grant A",
      additionalInfo: "x".repeat(10001),
      sessionId: "s1",
    });
    await expect(started).rejects.toBeInstanceOf(InputTooLongError);
    await expect(started).rejects.toThrow(message);
  });

  it("opens the access-denied dialog when the grant belongs to another state", async () => {
    const denied = { error: "ACCESS_DENIED_STATE", message: "This grant belongs to another state." };
    stubFetch({ [START]: json(denied, 403) });
    const heard = vi.fn();
    window.addEventListener(ACCESS_DENIED_EVENT, heard);
    try {
      const started = new DraftsClient(testConfig).startDraftGeneration({ documentIdentifier: "Grant A", sessionId: "s1" });
      await expect(started).rejects.toBeInstanceOf(AccessDeniedError);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(ACCESS_DENIED_EVENT, heard);
    }
  });

  it("carries the API's message when there is nothing to write from", async () => {
    const message = "Add your project basics or answer some questions first; GrantWell needs something to write from.";
    stubFetch({ [START]: json({ error: "NO_MATERIAL", message }, 400) });
    const started = new DraftsClient(testConfig).startDraftGeneration({ query: "q", documentIdentifier: "Grant A", sessionId: "s1" });
    await expect(started).rejects.toBeInstanceOf(NoMaterialError);
    await expect(started).rejects.toThrow(message);
  });
});

describe("DraftsClient.updateDraft", () => {
  it("passes on the server's message when the application is too large to save", async () => {
    stubFetch({
      "POST /user-draft": json({ error: "too_large", message: "This application is too large to save. Shorten a long section and try again." }, 413),
    });
    await expect(
      client().updateDraft({ sessionId: "s1", title: "", documentIdentifier: "Grant A", sections: {} })
    ).rejects.toThrow("This application is too large to save. Shorten a long section and try again.");
  });
});

describe("DraftsClient.createDraft", () => {
  it("shows the server's message from an object body", async () => {
    stubFetch({ "POST /user-draft": json({ error: "Unauthorized: missing JWT claims" }, 401) });
    await expect(client().createDraft({ sessionId: "d1", title: "Application", documentIdentifier: "Bridge Grant/" }))
      .rejects.toThrow("Unauthorized: missing JWT claims");
  });
});

describe("DraftsClient errors from the draft handler", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["getDraft", () => client().getDraft({ sessionId: "s1" })],
    ["getDrafts", () => client().getDrafts()],
    ["deleteDraft", () => client().deleteDraft("s1")],
    ["updateDraft", () => client().updateDraft({ sessionId: "s1", title: "A", documentIdentifier: "Grant A" })],
    ["createDraft", () => client().createDraft({ sessionId: "s1", title: "A", documentIdentifier: "Grant A" })],
  ])("%s shows the handler's { error } message", async (_name, call) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch({ [DRAFT]: json({ error: "Draft not found for this user" }, 400) });
    await expect(call()).rejects.toThrow("Draft not found for this user");
  });
});
