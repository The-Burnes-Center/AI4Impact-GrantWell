import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const htmlToDocx = vi.hoisted(() => vi.fn(async (_html: string) => Buffer.from("docx")));

vi.mock("module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("module")>();
  const fakes: Record<string, unknown> = {
    "html-to-docx": htmlToDocx,
    jszip: { loadAsync: async () => ({ file: () => null }) },
  };
  return { ...actual, createRequire: () => (id: string) => fakes[id] };
});

let handler: (event: any) => Promise<{ statusCode: number; body: string }>;
beforeAll(async () => {
  ({ handler } = await import("../../lib/chatbot-api/functions/application-docx-generator/index.mjs"));
});

beforeEach(() => {
  htmlToDocx.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const draftData = {
  title: "Application for Clean Water",
  projectBasics: {
    projectName: "River Project",
    organizationName: "Town of Example",
    contactName: "Pat Example",
    contactEmail: "pat@example.org",
  },
  sections: { Summary: "We will clean the river." },
};

const exportDocx = async (body: Record<string, unknown>) => {
  const res = await handler({ body: JSON.stringify(body) });
  expect(res.statusCode).toBe(200);
  return htmlToDocx.mock.calls[0][0];
};

describe("application docx generator cover", () => {
  it("leaves contact details off the cover by default", async () => {
    const html = await exportDocx({ draftData });
    expect(html).toContain("River Project");
    expect(html).toContain("Town of Example");
    expect(html).not.toContain("Pat Example");
    expect(html).not.toContain("pat@example.org");
    expect(html).not.toContain("Contact");
  });

  it("leaves snake_case contact fields off the cover too", async () => {
    const html = await exportDocx({
      draftData: { ...draftData, projectBasics: { contact_name: "Pat Example", contact_email: "pat@example.org" } },
      includeContactDetails: false,
    });
    expect(html).not.toContain("Pat Example");
    expect(html).not.toContain("pat@example.org");
  });

  it("puts contact details on the cover when the request opts in", async () => {
    const html = await exportDocx({ draftData, includeContactDetails: true });
    expect(html).toContain("<strong>Contact name:</strong> Pat Example");
    expect(html).toContain("<strong>Contact email:</strong> pat@example.org");
    expect(html).toContain("River Project");
  });

  it("labels every cover field in sentence case, snake_case and unknown fields too", async () => {
    const html = await exportDocx({
      draftData: { ...draftData, projectBasics: { projectName: "River", zip_code: "01060", requested_amount: "$5", budgetJustification: "Pumps" } },
    });
    for (const label of ["Project name", "ZIP code", "Requested amount", "Budget justification"]) {
      expect(html).toContain(`<strong>${label}:</strong>`);
    }
  });

  it("exports sections in the application's order under their names", async () => {
    const html = await exportDocx({
      draftData: {
        ...draftData,
        sections: { "2": "Second text.", need: "Need text.", "custom-annex": "Annex text." },
        sectionOrder: [
          { id: "need", name: "Statement of Need" },
          { id: "2", name: "Budget" },
          { id: "custom-annex", name: "Annex" },
        ],
      },
    });
    const at = (text: string) => html.indexOf(text);
    expect(at("Statement of Need")).toBeGreaterThan(-1);
    expect(at("Need text.")).toBeLessThan(at("Second text."));
    expect(at("Second text.")).toBeLessThan(at("Annex text."));
    expect(html).toContain("2. Budget");
    expect(html).not.toContain("custom-annex");
  });

  it("still rejects a request without draftData", async () => {
    const res = await handler({ body: JSON.stringify({}) });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("draftData is required");
    expect((res as any).headers).toEqual({ "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" });
  });

  it("sends the file with only the shared CORS header", async () => {
    const res: any = await handler({ body: JSON.stringify({ draftData }) });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toEqual({
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "Content-Disposition": 'attachment; filename="grant-application.docx"',
    });
  });
});

describe("application docx generator section bodies", () => {
  it("hands html-to-docx real links and nested lists", async () => {
    const html = await exportDocx({
      draftData: {
        ...draftData,
        sections: { Summary: "See the [plan](https://example.org/plan).\n\n- one\n  - inner\n- two" },
      },
    });
    expect(html).toContain('See the <a href="https://example.org/plan">plan</a>.');
    expect(html).toContain("<ul><li>one<ul><li>inner</li></ul></li><li>two</li></ul>");
  });
});
