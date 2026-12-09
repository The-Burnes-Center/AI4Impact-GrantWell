import { useEffect } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { json, stubFetch, type RouteRequest } from "../../test/fetch-routes";
import { renderApp } from "../../test/render";
import { useDraftSave, type DraftSyncEvent } from "../../hooks/use-draft-save";
import { NotificationProvider } from "../../components/notifications/NotificationManager";
import NotificationBar from "../../components/notifications/NotificationBar";
import SectionEditor from "./SectionsEditor";
import { editorText, typeAtEnd } from "../../test/prosemirror-dom";

const DRAFT = "POST /user-draft";
const SUMMARY = "GET /s3-nofo-summary";
const JOB = "GET /draft-generation-jobs/job-1";

const GRANT = {
  data: {
    ProjectNarrativeSections: [
      { item: "Statement of Need", description: "Why the project is needed." },
      { item: "Budget", description: "What it costs." },
    ],
  },
};
const ORDER = [
  { id: "statement-of-need", name: "Statement of Need" },
  { id: "budget", name: "Budget" },
];

function Editor({
  delay = 10,
  onSync,
  ...props
}: {
  activeJobId?: string;
  isGenerating?: boolean;
  onBack?: () => void;
  delay?: number;
  onSync?: (event: DraftSyncEvent) => void;
}) {
  const draftSave = useDraftSave({ sessionId: "s1", documentIdentifier: "Grant A", delay, persistOnExit: false });
  const { subscribe } = draftSave;
  useEffect(() => (onSync ? subscribe(onSync) : undefined), [subscribe, onSync]);
  return (
    <SectionEditor
      onContinue={() => {}}
      selectedNofo="Grant A"
      sessionId="s1"
      draftSave={draftSave}
      {...props}
    />
  );
}

interface Fake {
  row: Record<string, unknown>;
  job?: Record<string, unknown>;
  itemBytes?: number;
  versionStatus?: number;
}

function stubServer(fake: Fake, grant: unknown = GRANT) {
  return stubFetch({
    [SUMMARY]: json(grant),
    [JOB]: () => json(fake.job ?? { jobId: "job-1", status: "in_progress" }),
    [DRAFT]: (req: RouteRequest) => {
      const body = req.body as Record<string, unknown>;
      switch (body.operation) {
        case "get_draft":
          return json(fake.row);
        case "update_draft":
          fake.row = { ...fake.row, sections: body.sections, section_order: body.section_order ?? fake.row.section_order };
          return json({
            ...fake.row,
            sectionOrder: fake.row.section_order,
            rev: 2,
            itemBytes: fake.itemBytes ?? 2000,
            itemLimitBytes: 409600,
          });
        case "list_draft_versions":
          return json({ versions: [] });
        case "create_draft_version":
          return json({ rev: 3, label: null, oversize: false }, fake.versionStatus ?? 200);
        default:
          return json({});
      }
    },
  });
}

const updates = (net: ReturnType<typeof stubFetch>) =>
  net.to(DRAFT).map((r) => r.body as Record<string, unknown>).filter((b) => b.operation === "update_draft");

describe("SectionsEditor while the AI writes", () => {
  it("keeps every section read-only, saves nothing typed, and unlocks with the server's text", async () => {
    const fake: Fake = {
      row: {
        session_id: "s1",
        status: "generating_draft",
        sections: { "statement-of-need": "Earlier text" },
        section_order: ORDER,
        rev: 1,
      },
    };
    const net = stubServer(fake);
    const { user } = renderApp(<Editor activeJobId="job-1" isGenerating />);

    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await waitFor(() => expect(editorText(editor)).toBe("Earlier text"));
    expect(editor).toHaveAttribute("contenteditable", "false");
    expect(editor).toHaveAttribute("aria-readonly", "true");
    expect(editor).toHaveAccessibleDescription(/read-only while they are being written/);
    expect(screen.getByRole("button", { name: /Version history/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Add section/ })).toBeDisabled();

    await user.type(editor, " and more");
    expect(editorText(editor)).toBe("Earlier text");
    expect(updates(net)).toEqual([]);

    fake.row = {
      ...fake.row,
      status: "editing_sections",
      sections: { "statement-of-need": "Kept by the server", budget: "AI budget" },
    };
    fake.job = {
      jobId: "job-1",
      status: "completed",
      sections: { "statement-of-need": "AI need", budget: "AI budget" },
    };

    await waitFor(
      () => {
        expect(editor).toHaveAttribute("contenteditable", "true");
        expect(editorText(editor)).toBe("Kept by the server");
      },
      { timeout: 5000 }
    );
    expect(editor).not.toHaveAttribute("aria-readonly");
    expect(updates(net)).toEqual([]);
  });
});

describe("SectionsEditor sections", () => {
  it("shows an empty state for a grant without narrative sections and lets the applicant add one", async () => {
    const fake: Fake = { row: { session_id: "s1", status: "editing_sections", sections: {}, section_order: [], rev: 1 } };
    const net = stubServer(fake, { data: { ProjectNarrativeSections: [] } });
    const { user } = renderApp(<Editor />);

    expect(
      await screen.findByText("This grant doesn't list narrative sections. Add your own section to start writing.")
    ).toBeInTheDocument();
    expect(screen.queryByText("Project Summary")).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Section name"), "Annex");
    await user.click(screen.getByRole("button", { name: "Add section" }));

    expect(await screen.findByRole("heading", { name: "Annex" })).toBeInTheDocument();
    await waitFor(() => expect(updates(net)).toHaveLength(1));
    expect(updates(net)[0]).toMatchObject({
      sections: { "custom-annex": "" },
      section_order: [{ id: "custom-annex", name: "Annex" }],
    });
  });

  it("converts an application saved under section names the first time it opens", async () => {
    const fake: Fake = {
      row: { session_id: "s1", status: "editing_sections", sections: { "Statement of Need": "Old text" }, rev: 4 },
    };
    const net = stubServer(fake);
    renderApp(<Editor />);

    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await waitFor(() => expect(editorText(editor)).toBe("Old text"));
    await waitFor(() => expect(updates(net)).toHaveLength(1));
    expect(updates(net)[0]).toMatchObject({
      sections: { "statement-of-need": "Old text" },
      section_order: ORDER,
    });
  });
});

describe("SectionsEditor opened from Review", () => {
  it("opens the section Review asked for, once", async () => {
    localStorage.setItem("gw:draft:s1:openSection", JSON.stringify("budget"));
    const fake: Fake = {
      row: { session_id: "s1", status: "editing_sections", sections: { budget: "Money" }, section_order: ORDER, rev: 1 },
    };
    stubServer(fake);
    renderApp(<Editor />);

    const editor = await screen.findByRole("textbox", { name: "Budget" });
    await waitFor(() => expect(editorText(editor)).toBe("Money"));
    expect(localStorage.getItem("gw:draft:s1:openSection")).toBe("null");
  });
});

describe("SectionsEditor notes on sections the AI skipped or shortened", () => {
  const SKIP = "Not drafted: answer questions 2 and 3 or add details about your project's need";

  it("says what to fill in for an empty skipped section, and that a section was shortened", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    stubServer({
      row: {
        session_id: "s1",
        status: "editing_sections",
        sections: { "statement-of-need": "", budget: "Meals cost $3 each." },
        section_order: ORDER,
        sections_skipped: { "statement-of-need": SKIP },
        sections_trimmed: { budget: { unit: "characters", max: 3000 } },
        rev: 1,
      },
    });
    const { user } = renderApp(<Editor />);

    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    expect(await screen.findByText(`${SKIP}.`)).toBeInTheDocument();
    expect(editor).toHaveAccessibleDescription(`${SKIP}.`);
    expect(screen.getByRole("button", { name: /Statement of Need.*not drafted/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^2 Budget/ }));
    const budget = await screen.findByRole("textbox", { name: "Budget" });
    expect(await screen.findByText("Shortened to fit the 3,000-character limit.")).toBeInTheDocument();
    expect(budget).toHaveAccessibleDescription("Shortened to fit the 3,000-character limit.");
    expect(screen.queryByText(`${SKIP}.`)).not.toBeInTheDocument();
  });

  it("drops the note once the applicant writes in the section", async () => {
    stubServer({
      row: {
        session_id: "s1",
        status: "editing_sections",
        sections: { "statement-of-need": "Our own words." },
        section_order: ORDER,
        sections_skipped: { "statement-of-need": SKIP },
        rev: 1,
      },
    });
    renderApp(<Editor />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await waitFor(() => expect(editorText(editor)).toBe("Our own words."));
    expect(screen.queryByText(`${SKIP}.`)).not.toBeInTheDocument();
  });

  it("shows a skipped section's note instead of a spinner while the others are written", async () => {
    const fake: Fake = {
      row: { session_id: "s1", status: "generating_draft", sections: {}, section_order: ORDER, rev: 1 },
      job: { jobId: "job-1", status: "in_progress", totalSections: 1, sectionsSkipped: { "statement-of-need": SKIP } },
    };
    stubServer(fake);
    renderApp(<Editor activeJobId="job-1" isGenerating />);
    expect(await screen.findByText(`${SKIP}.`, undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByText("Generating Statement of Need...")).not.toBeInTheDocument();
    expect(screen.getByText(/Generating sections \(0\/1\)/)).toBeInTheDocument();
  });

  it("tells the applicant when a draft had nothing to write from", async () => {
    stubServer({
      row: { session_id: "s1", status: "generating_draft", sections: {}, section_order: ORDER, rev: 1 },
      job: {
        jobId: "job-1",
        status: "error",
        errorCode: "NO_MATERIAL",
        error: "Add your project basics or answer some questions first; GrantWell needs something to write from.",
      },
    });
    renderApp(
      <NotificationProvider>
        <NotificationBar />
        <Editor activeJobId="job-1" isGenerating />
      </NotificationProvider>
    );
    const message = await screen.findByText(
      "Add your project basics or answer some questions first; GrantWell needs something to write from.",
      undefined,
      { timeout: 5000 }
    );
    expect(screen.getAllByRole("alert").some((region) => region.contains(message))).toBe(true);
  });
});

describe("SectionsEditor versions", () => {
  const saveVersion = async (versionStatus: number) => {
    const fake: Fake = {
      row: { session_id: "s1", status: "editing_sections", sections: { budget: "x" }, section_order: ORDER, rev: 1 },
      versionStatus,
    };
    stubServer(fake);
    const { user } = renderApp(
      <NotificationProvider>
        <NotificationBar />
        <Editor />
      </NotificationProvider>
    );
    await screen.findByRole("textbox", { name: "Statement of Need" });
    await user.click(screen.getByRole("button", { name: "Save version" }));
    const dialog = await screen.findByRole("dialog", { name: "Save a version" });
    await user.click(within(dialog).getByRole("button", { name: "Save version" }));
  };

  it("announces a saved version", async () => {
    await saveVersion(200);
    const message = await screen.findByText("Version saved.");
    expect(screen.getAllByRole("status").some((region) => region.contains(message))).toBe(true);
  });

  it("announces a version that could not be saved", async () => {
    await saveVersion(500);
    const message = await screen.findByText("The version could not be saved. Please try again.");
    expect(screen.getAllByRole("alert").some((region) => region.contains(message))).toBe(true);
  });
});

describe("SectionsEditor rewriting failed sections", () => {
  it("says the AI writer waits while the grant is in review, and keeps the failed sections to retry later", async () => {
    let row: Record<string, unknown> = {
      session_id: "s1",
      status: "generating_draft",
      sections: {},
      section_order: ORDER,
      rev: 1,
    };
    const net = stubFetch({
      [SUMMARY]: json({ inReview: true, ...GRANT }),
      [JOB]: json({ jobId: "job-1", status: "partial", sections: { "statement-of-need": "AI need" }, failedSections: ["budget"] }),
      "GET /s3-nofo-questions": json({ data: { questions: [] } }),
      "POST /draft-generation": json({ error: "GRANT_IN_REVIEW", message: "This grant is being reviewed and will be back soon." }, 409),
      [DRAFT]: (req: RouteRequest) => {
        const body = req.body as Record<string, unknown>;
        if (body.operation === "get_draft") return json(row);
        if (body.operation === "update_draft") {
          row = { ...row, sections: body.sections, status: body.status ?? row.status };
          return json({ ...row, sectionOrder: ORDER, rev: 2, itemBytes: 2000, itemLimitBytes: 409600 });
        }
        return json({ versions: [] });
      },
    });
    const { user } = renderApp(
      <NotificationProvider>
        <NotificationBar />
        <Editor activeJobId="job-1" isGenerating />
      </NotificationProvider>
    );

    const retry = await screen.findByRole("button", { name: "Retry failed sections" }, { timeout: 5000 });
    await user.click(retry);

    const message = await screen.findByText("This grant is being reviewed and will be back soon.");
    expect(screen.getAllByRole("alert").some((region) => region.contains(message))).toBe(true);
    expect(screen.getByRole("button", { name: "Retry failed sections" })).toBeInTheDocument();
    expect(net.last("POST /draft-generation").body).toMatchObject({ sectionIds: ["budget"] });
    expect(net.to(SUMMARY).every((r) => r.url.searchParams.get("for") === "application")).toBe(true);
  });
});

describe("SectionsEditor while the grant is in review", () => {
  const row = { session_id: "s1", status: "editing_sections", sections: { "statement-of-need": "My text" }, section_order: ORDER, rev: 1 };

  it("shows only section names with a note, and keeps the applicant's text editable", async () => {
    const net = stubServer({ row: { ...row } }, { inReview: true, ...GRANT });
    const { user } = renderApp(<Editor />);

    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await waitFor(() => expect(editorText(editor)).toBe("My text"));
    expect(screen.getByText("This grant is being reviewed, so its section guidance is hidden for now.")).toBeInTheDocument();
    expect(screen.queryByText("Why the project is needed.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Budget/ })).toBeInTheDocument();

    await typeAtEnd(user, editor, " and more");
    expect(editorText(editor)).toBe("My text and more");
    await waitFor(() => expect(updates(net).slice(-1)[0]?.sections).toMatchObject({ "statement-of-need": "My text and more" }));
  });

  it("shows the note only on the grant's own sections, not on one the applicant added", async () => {
    const order = [...ORDER, { id: "custom-partners", name: "Partners" }];
    stubServer({ row: { ...row, sections: { ...row.sections, "custom-partners": "Our partners" }, section_order: order } }, { inReview: true, ...GRANT });
    // jsdom has no layout, so it leaves scrollIntoView out.
    Element.prototype.scrollIntoView = vi.fn();
    const { user } = renderApp(<Editor />);

    await screen.findByRole("textbox", { name: "Statement of Need" });
    expect(screen.getByText(/section guidance is hidden/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Partners/ }));
    await screen.findByRole("textbox", { name: "Partners" });
    expect(screen.queryByText(/section guidance is hidden/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Budget/ }));
    await screen.findByRole("textbox", { name: "Budget" });
    expect(screen.getByText(/section guidance is hidden/)).toBeInTheDocument();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("shows the grant's guidance once it is out of review", async () => {
    stubServer({ row: { ...row } });
    renderApp(<Editor />);

    expect(await screen.findByText("Why the project is needed.")).toBeInTheDocument();
    expect(screen.queryByText(/section guidance is hidden/)).not.toBeInTheDocument();
  });
});

describe("SectionsEditor size", () => {
  it("warns once a save brings the application close to its storage limit", async () => {
    const fake: Fake = {
      row: { session_id: "s1", status: "editing_sections", sections: { budget: "x" }, section_order: ORDER, rev: 1 },
      itemBytes: 320_000,
    };
    stubServer(fake);
    const { user } = renderApp(<Editor />);

    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    expect(screen.queryByText(/close to its size limit/)).not.toBeInTheDocument();
    await typeAtEnd(user, editor, "More");

    expect(await screen.findByText(/This application is close to its size limit/)).toBeInTheDocument();
  });
});

describe("SectionsEditor announcements and names", () => {
  it("announces generation progress from the sidebar only, under a stable h2, with the visible label first in each name", async () => {
    const fake: Fake = {
      row: { session_id: "s1", status: "generating_draft", sections: {}, section_order: ORDER, rev: 1 },
    };
    stubServer(fake);
    renderApp(<Editor activeJobId="job-1" isGenerating />);

    const banner = await screen.findByText(/Generating sections \(/);
    expect(banner.closest("[role=status], [aria-live]")).toBeNull();
    await waitFor(() =>
      expect(screen.getAllByRole("status").filter((r) => /Generating sections/.test(r.textContent ?? ""))).toHaveLength(1)
    );

    expect(screen.getByRole("heading", { level: 2, name: "Sections" })).toBeInTheDocument();
    expect(screen.getByText(/\d+\/2 generated/).closest("h2, h3")).toBeNull();

    const first = screen.getByRole("button", { name: /^1 Statement of Need, section 1 of 2/ });
    expect(first.textContent).toContain("1Statement of Need");
  });

  it("leaves the save announcement to the autosave indicator", async () => {
    const fake: Fake = {
      row: { session_id: "s1", status: "editing_sections", sections: { budget: "x" }, section_order: ORDER, rev: 1 },
    };
    stubServer(fake);
    const { user } = renderApp(<Editor />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await typeAtEnd(user, editor, "More");

    await waitFor(() => expect(screen.getAllByRole("status").some((r) => r.textContent === "Saved")).toBe(true));
    expect(screen.queryByText("Progress saved")).not.toBeInTheDocument();
    expect(screen.getAllByRole("status").filter((r) => /saved/i.test(r.textContent ?? ""))).toHaveLength(1);
  });
});

describe("SectionsEditor footer", () => {
  it("goes back to Additional information from the first section and to the previous section after that, with one filled button", async () => {
    const fake: Fake = {
      row: { session_id: "s1", status: "editing_sections", sections: { budget: "x" }, section_order: ORDER, rev: 1 },
    };
    stubServer(fake);
    const onBack = vi.fn();
    const { user } = renderApp(<Editor onBack={onBack} />);
    await screen.findByRole("textbox", { name: "Statement of Need" });

    expect(screen.queryByRole("button", { name: "Previous section" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save version" })).toHaveClass("gw-btn--secondary");
    expect(screen.getByRole("button", { name: "Save section & continue" })).toHaveClass("gw-btn--primary");

    await user.click(screen.getByRole("button", { name: "Save section & continue" }));
    await screen.findByRole("textbox", { name: "Budget" });
    expect(screen.queryByRole("button", { name: "Back to additional information" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Previous section" }));
    await screen.findByRole("textbox", { name: "Statement of Need" });

    await user.click(screen.getByRole("button", { name: "Back to additional information" }));
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
  });
});

type Body = Record<string, unknown>;

interface Server {
  row: Body;
  versions: Body[];
  details: Record<number, Body>;
  events: string[];
  update?: (body: Body) => Response;
  swap?: (body: Body) => Response | Promise<Response>;
  restore?: (body: Body) => Response;
}

const at = (day: number) => `2026-11-${String(day).padStart(2, "0")}T00:00:00Z`;

function draftServer(server: Server) {
  return stubFetch({
    [SUMMARY]: json(GRANT),
    [DRAFT]: (req: RouteRequest) => {
      const body = req.body as Body;
      const op = body.operation as string;
      server.events.push(op);
      switch (op) {
        case "get_draft":
          return json(server.row);
        case "update_draft":
          if (server.update) return server.update(body);
          server.row = {
            ...server.row,
            sections: body.sections,
            section_order: body.section_order ?? server.row.section_order,
            rev: (server.row.rev as number) + 1,
          };
          return json({ ...server.row, sectionOrder: server.row.section_order });
        case "list_draft_versions":
          return json({ versions: server.versions });
        case "get_draft_version":
          return json(server.details[body.rev as number] ?? {});
        case "swap_ai_text":
          return server.swap!(body);
        case "restore_draft_version":
          return server.restore!(body);
        case "create_draft_version":
          return json({ rev: 9, label: body.label ?? null, oversize: false });
        default:
          return json({});
      }
    },
  });
}

const requests = (net: ReturnType<typeof stubFetch>, operation: string) =>
  net.to(DRAFT).map((r) => r.body as Body).filter((b) => b.operation === operation);

const NEED_TEXT = { ai: "AI need", before: "My need" };

const aiRow = (): Body => ({
  session_id: "s1",
  status: "editing_sections",
  sections: { "statement-of-need": NEED_TEXT.ai, budget: "Money" },
  section_order: ORDER,
  rev: 3,
  aiSwap: { "statement-of-need": "ai" },
});

/** Behaves like the server: swaps the section to its other kept text and flips the slot. */
const swapping = (server: Server) => (body: Body) => {
  const id = body.section_id as string;
  const next = (server.row.aiSwap as Record<string, "ai" | "before">)[id] === "ai" ? "before" : "ai";
  server.row = {
    ...server.row,
    sections: { ...(server.row.sections as Body), [id]: NEED_TEXT[next] },
    rev: (server.row.rev as number) + 1,
    aiSwap: { [id]: next },
  };
  return json({ draft: server.row, rev: server.row.rev, aiSwap: server.row.aiSwap });
};

const withNotices = (editor: React.ReactElement) => (
  <NotificationProvider>
    <NotificationBar />
    {editor}
  </NotificationProvider>
);

const newServer = (row: Body, extra: Partial<Server> = {}): Server => ({
  row,
  versions: [],
  details: {},
  events: [],
  ...extra,
});

describe("SectionsEditor AI text note", () => {
  it("swaps between the AI's text and the earlier text in place, keeping focus on the button and saying what happened", async () => {
    const server = newServer(aiRow());
    server.swap = swapping(server);
    const net = draftServer(server);
    const { user } = renderApp(withNotices(<Editor />));

    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    expect(await screen.findByText("The AI rewrote this section. Your earlier text is saved.")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Put back my earlier text" });

    await user.click(button);
    await waitFor(() => expect(editorText(editor)).toBe("My need"));
    expect(button).toHaveAccessibleName("Use the AI text again");
    expect(button).toHaveFocus();
    const note = screen.getByText("Your earlier text is back. The AI text is saved.");
    expect(note.closest("[role=status], [role=alert]")).toBeNull();
    const said = await screen.findByText("Your earlier text is back.");
    expect(said.closest("[role=status]")).not.toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(requests(net, "swap_ai_text")).toEqual([
      expect.objectContaining({ section_id: "statement-of-need", expected_rev: 3 }),
    ]);

    await user.click(button);
    await waitFor(() => expect(editorText(editor)).toBe("AI need"));
    expect(button).toHaveAccessibleName("Put back my earlier text");
    expect(button).toHaveFocus();
    expect(await screen.findByText("The AI text is back.")).toBeInTheDocument();
    expect(requests(net, "swap_ai_text")[1]).toMatchObject({ expected_rev: 4 });
    expect(requests(net, "update_draft")).toEqual([]);
  });

  it("is not offered when the server keeps no other text for the section", async () => {
    const row = aiRow();
    delete row.aiSwap;
    draftServer(newServer(row));
    renderApp(<Editor />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await waitFor(() => expect(editorText(editor)).toBe("AI need"));
    expect(screen.queryByText(/The AI rewrote this section/)).not.toBeInTheDocument();
  });

  it("is not offered while the AI is writing", async () => {
    const row = { ...aiRow(), status: "generating_draft" };
    stubFetch({
      [SUMMARY]: json(GRANT),
      [JOB]: json({ jobId: "job-1", status: "in_progress" }),
      [DRAFT]: (req: RouteRequest) =>
        (req.body as Body).operation === "get_draft" ? json(row) : json({ versions: [] }),
    });
    renderApp(<Editor activeJobId="job-1" isGenerating />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await waitFor(() => expect(editorText(editor)).toBe("AI need"));
    expect(screen.queryByText(/The AI rewrote this section/)).not.toBeInTheDocument();
  });

  it("goes away once the section is edited, and stays away after switching sections", async () => {
    draftServer(newServer(aiRow()));
    const { user } = renderApp(<Editor />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await screen.findByRole("button", { name: "Put back my earlier text" });

    await typeAtEnd(user, editor, "!");
    expect(screen.queryByRole("button", { name: "Put back my earlier text" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^2 Budget/ }));
    await screen.findByRole("textbox", { name: "Budget" });
    await user.click(screen.getByRole("button", { name: /^1 Statement of Need/ }));
    await screen.findByRole("textbox", { name: "Statement of Need" });
    expect(screen.queryByText(/The AI rewrote this section/)).not.toBeInTheDocument();
  });

  it("locks the editor while the text is being switched, so nothing typed meanwhile is thrown away", async () => {
    const server = newServer(aiRow());
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const swap = swapping(server);
    server.swap = (body) => held.then(() => swap(body));
    draftServer(server);
    const { user } = renderApp(<Editor />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    expect(editor).not.toHaveAttribute("aria-readonly");

    await user.click(await screen.findByRole("button", { name: "Put back my earlier text" }));
    await waitFor(() => expect(editor).toHaveAttribute("aria-readonly", "true"));

    release();
    await waitFor(() => expect(editorText(editor)).toBe("My need"));
    await waitFor(() => expect(editor).not.toHaveAttribute("aria-readonly"));
  });

  it("stores typing waiting to be saved before it switches the text", async () => {
    const server = newServer(aiRow());
    server.swap = swapping(server);
    const net = draftServer(server);
    const { user } = renderApp(<Editor delay={60_000} />);
    await screen.findByRole("textbox", { name: "Statement of Need" });

    await user.click(screen.getByRole("button", { name: /^2 Budget/ }));
    await typeAtEnd(user, await screen.findByRole("textbox", { name: "Budget" }), " more");
    await user.click(screen.getByRole("button", { name: /^1 Statement of Need/ }));
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    expect(requests(net, "update_draft")).toEqual([]);

    await user.click(await screen.findByRole("button", { name: "Put back my earlier text" }));
    await waitFor(() => expect(editorText(editor)).toBe("My need"));
    expect(server.events.filter((op) => op === "update_draft" || op === "swap_ai_text")).toEqual([
      "update_draft",
      "swap_ai_text",
    ]);
    expect(requests(net, "update_draft")[0]).toMatchObject({ sections: { budget: "Money more" }, expected_rev: 3 });
    expect(requests(net, "swap_ai_text")[0]).toMatchObject({ expected_rev: 4 });
  });

  it("switches nothing when that typing cannot be saved, and says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = newServer(aiRow(), { update: () => json({ message: "down" }, 500) });
    server.swap = swapping(server);
    const net = draftServer(server);
    const { user } = renderApp(<Editor delay={60_000} />);
    await screen.findByRole("textbox", { name: "Statement of Need" });
    await user.click(screen.getByRole("button", { name: /^2 Budget/ }));
    await typeAtEnd(user, await screen.findByRole("textbox", { name: "Budget" }), " more");
    await user.click(screen.getByRole("button", { name: /^1 Statement of Need/ }));
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });

    await user.click(await screen.findByRole("button", { name: "Put back my earlier text" }));
    const message = await screen.findByText("Couldn't switch the text. Check your connection and try again.");
    expect(message.closest("[role=alert]")).not.toBeNull();
    expect(requests(net, "swap_ai_text")).toEqual([]);
    expect(editorText(editor)).toBe("AI need");
  });

  it("shows the newer text when another tab changed the application first", async () => {
    const server = newServer(aiRow());
    server.swap = () => {
      server.row = { ...server.row, sections: { "statement-of-need": "Other tab text", budget: "Money" }, rev: 5, aiSwap: {} };
      return json({ error: "conflict", current: server.row }, 409);
    };
    draftServer(server);
    const { user } = renderApp(<Editor />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });

    await user.click(await screen.findByRole("button", { name: "Put back my earlier text" }));
    const message = await screen.findByText(/changed in another tab or window, so the text wasn't switched/);
    expect(message.closest("[role=alert]")).not.toBeNull();
    await waitFor(() => expect(editorText(editor)).toBe("Other tab text"));
    expect(screen.queryByText(/The AI rewrote this section/)).not.toBeInTheDocument();
  });

  it("quietly drops the note and reloads when the section no longer holds the AI's text", async () => {
    const server = newServer(aiRow());
    server.swap = () => {
      server.row = { ...server.row, sections: { "statement-of-need": "Changed elsewhere", budget: "Money" }, rev: 4, aiSwap: {} };
      return json({ error: "ai_text_changed" }, 409);
    };
    draftServer(server);
    const { user } = renderApp(<Editor />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });

    await user.click(await screen.findByRole("button", { name: "Put back my earlier text" }));
    await waitFor(() => expect(editorText(editor)).toBe("Changed elsewhere"));
    expect(screen.queryByText(/The AI rewrote this section/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn't switch the text/)).not.toBeInTheDocument();
    expect(server.events.filter((op) => op === "get_draft")).toHaveLength(2);
  });
});

describe("SectionsEditor saving a version", () => {
  it("saves with Enter in the label field, and forgets a label that was cancelled", async () => {
    const server = newServer({ session_id: "s1", status: "editing_sections", sections: { budget: "x" }, section_order: ORDER, rev: 1 });
    const net = draftServer(server);
    const { user } = renderApp(withNotices(<Editor />));
    await screen.findByRole("textbox", { name: "Statement of Need" });

    const trigger = screen.getByRole("button", { name: "Save version" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    await user.click(trigger);
    await user.type(screen.getByLabelText("Label (optional)"), "First draft{Enter}");
    expect(await screen.findByText("Version saved.")).toBeInTheDocument();
    expect(requests(net, "create_draft_version")).toEqual([expect.objectContaining({ label: "First draft" })]);

    await user.click(screen.getByRole("button", { name: "Save version" }));
    await user.type(screen.getByLabelText("Label (optional)"), "Not this");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Save version" }));
    expect(screen.getByLabelText("Label (optional)")).toHaveValue("");
  });

  it("makes no version when the text itself could not be saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = newServer(
      { session_id: "s1", status: "editing_sections", sections: { budget: "x" }, section_order: ORDER, rev: 1 },
      { update: () => json({ message: "down" }, 500) }
    );
    const net = draftServer(server);
    const { user } = renderApp(withNotices(<Editor delay={60_000} />));
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await typeAtEnd(user, editor, "New");

    await user.click(screen.getByRole("button", { name: "Save version" }));
    await user.click(within(screen.getByRole("dialog", { name: "Save a version" })).getByRole("button", { name: "Save version" }));
    expect(await screen.findByText("The version could not be saved. Please try again.")).toBeInTheDocument();
    expect(screen.queryByText("Version saved.")).not.toBeInTheDocument();
    expect(requests(net, "create_draft_version")).toEqual([]);
  });
});

describe("SectionsEditor restoring from version history", () => {
  const versionRows = (): Body[] => [
    { rev: 3, created_at: at(20), source: "manual", changed_sections: ["statement-of-need"], total_word_count: 2 },
    { rev: 2, created_at: at(19), source: "manual", changed_sections: ["statement-of-need"], total_word_count: 4 },
  ];

  it("stores typing waiting to be saved first, and that typing does not come back over the restored text", async () => {
    const server = newServer(
      { session_id: "s1", status: "editing_sections", sections: { "statement-of-need": "Now", budget: "Money" }, section_order: ORDER, rev: 3 },
      {
        versions: versionRows(),
        details: {
          2: {
            rev: 2,
            created_at: at(19),
            source: "manual",
            changed_sections: ["statement-of-need"],
            content: { sections: { "statement-of-need": "Old words", budget: "Money" }, section_order: ORDER },
          },
        },
      }
    );
    server.restore = () => {
      const rev = (server.row.rev as number) + 1;
      server.row = { ...server.row, sections: { "statement-of-need": "Old words", budget: "Money" }, rev };
      server.versions = [
        { rev, created_at: at(21), source: "restore", changed_sections: ["statement-of-need"], total_word_count: 2 },
        ...server.versions,
      ];
      return json({ restoredFrom: 2, restoredSections: ["statement-of-need"], rev });
    };
    const net = draftServer(server);
    const { user } = renderApp(<Editor delay={60_000} />);
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await typeAtEnd(user, editor, " typed");

    await user.click(screen.getByRole("button", { name: /Version history/ }));
    const panel = await screen.findByRole("dialog", { name: "Version history" });
    await user.click(await within(panel).findByRole("button", { name: /Your edit/ }));
    await waitFor(() => expect(within(panel).getByRole("heading", { level: 3 })).toHaveFocus());
    await user.click(within(panel).getByRole("button", { name: "Restore this section only" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Restore this section" })).getByRole("button", { name: "Restore" }));

    await waitFor(() => expect(editorText(editor)).toBe("Old words"));
    const writes = server.events.filter((op) => op === "update_draft" || op === "restore_draft_version");
    expect(writes).toEqual(["update_draft", "restore_draft_version"]);
    expect(requests(net, "update_draft")[0]).toMatchObject({ sections: { "statement-of-need": "Now typed" } });
    expect(requests(net, "restore_draft_version")[0]).toMatchObject({ expected_rev: 4, sections_only: ["statement-of-need"] });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests(net, "update_draft")).toHaveLength(1);
    expect(editorText(editor)).toBe("Old words");
  });

  const PARTNERS = { id: "custom-partners", name: "Partners" };
  const ANNEX = { id: "custom-annex", name: "Annex" };

  const wholeRestoreServer = (restoredOrder: { id: string; name: string }[]) => {
    const server = newServer(
      {
        session_id: "s1",
        status: "editing_sections",
        sections: { "statement-of-need": "A", budget: "B", "custom-partners": "Partners now", "custom-annex": "Annex now" },
        section_order: [...ORDER, PARTNERS, ANNEX],
        project_basics: { projectName: "New" },
        rev: 3,
      },
      {
        versions: versionRows(),
        details: {
          2: {
            rev: 2,
            created_at: at(19),
            source: "manual",
            changed_sections: ["statement-of-need"],
            content: { sections: { "statement-of-need": "Old A", "custom-partners": "Old partners", "custom-annex": "Old annex" }, section_order: restoredOrder },
          },
        },
      }
    );
    server.restore = () => {
      server.row = {
        ...server.row,
        sections: { "statement-of-need": "Old A", "custom-partners": "Old partners", "custom-annex": "Old annex" },
        section_order: restoredOrder,
        project_basics: { projectName: "Old" },
        rev: 4,
      };
      server.versions = [{ rev: 4, created_at: at(21), source: "restore", changed_sections: ["statement-of-need"], total_word_count: 4 }, ...server.versions];
      return json({ restoredFrom: 2, restoredSections: ["statement-of-need", "budget", "custom-partners", "custom-annex"], rev: 4 });
    };
    return server;
  };

  const restoreWholeFromPartners = async (user: ReturnType<typeof renderApp>["user"]) => {
    await screen.findByRole("textbox", { name: "Statement of Need" });
    await user.click(screen.getByRole("button", { name: /^3 Partners/ }));
    await screen.findByRole("textbox", { name: "Partners" });
    await user.click(screen.getByRole("button", { name: /Version history/ }));
    const panel = await screen.findByRole("dialog", { name: "Version history" });
    await user.click(await within(panel).findByRole("button", { name: /Your edit/ }));
    await user.click(await within(panel).findByRole("button", { name: "Restore whole application" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Restore whole application" })).getByRole("button", { name: "Restore" }));
    return panel;
  };

  it("brings every step up to date after a whole restore and keeps the open section by id", async () => {
    localStorage.setItem("gw:draft:s1:projectBasics", JSON.stringify({ projectName: "Stale" }));
    localStorage.setItem("gw:draft:s1:additionalInfo", JSON.stringify("Stale info"));
    draftServer(wholeRestoreServer([...ORDER, ANNEX, PARTNERS]));
    const events: DraftSyncEvent[] = [];
    const onSync = (event: DraftSyncEvent) => events.push(event);
    const { user } = renderApp(<Editor onSync={onSync} />);
    await restoreWholeFromPartners(user);

    await waitFor(() => expect(editorText(screen.getByRole("textbox", { name: "Partners" }))).toBe("Old partners"));
    expect(screen.getByRole("button", { name: /^4 Partners/ })).toBeInTheDocument();
    expect(events.slice(-1)[0]).toMatchObject({ reason: "replaced", draft: { projectBasics: { projectName: "Old" } } });
    expect(localStorage.getItem("gw:draft:s1:projectBasics")).toBeNull();
    expect(localStorage.getItem("gw:draft:s1:additionalInfo")).toBeNull();
  });

  it("moves to a neighbouring section and its title when the restore removed the open one", async () => {
    draftServer(wholeRestoreServer([...ORDER, ANNEX]));
    const { user } = renderApp(<Editor />);
    const panel = await restoreWholeFromPartners(user);

    await waitFor(() => expect(editorText(screen.getByRole("textbox", { name: "Annex" }))).toBe("Old annex"));
    await user.click(within(panel).getByRole("button", { name: "Close version history" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Annex" })).toHaveFocus());
  });
});

describe("SectionsEditor with the application open in two tabs", () => {
  it("retries a refused save with the other tab's text for the sections it did not touch, and shows that text", async () => {
    const server = newServer({
      session_id: "s1",
      status: "editing_sections",
      sections: { "statement-of-need": "Mine", budget: "Old budget" },
      section_order: ORDER,
      rev: 1,
    });
    const sent: Body[] = [];
    server.update = (body) => {
      sent.push(body);
      if (sent.length === 1) {
        server.row = { ...server.row, sections: { "statement-of-need": "Mine", budget: "Other tab budget" }, rev: 2 };
        return json({ error: "conflict", current: server.row }, 409);
      }
      server.row = { ...server.row, sections: body.sections, rev: (server.row.rev as number) + 1 };
      return json(server.row);
    };
    draftServer(server);
    const { user } = renderApp(withNotices(<Editor />));
    const editor = await screen.findByRole("textbox", { name: "Statement of Need" });
    await typeAtEnd(user, editor, " more");

    await waitFor(() =>
      expect(sent.slice(-1)[0]?.sections).toEqual({ "statement-of-need": "Mine more", budget: "Other tab budget" })
    );
    expect(sent[1]).toMatchObject({ expected_rev: 2 });
    expect(sent.slice(1).every((body) => (body.sections as Body).budget === "Other tab budget")).toBe(true);
    expect(await screen.findByText(/also edited in another tab or window/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^2 Budget/ }));
    await waitFor(() => expect(editorText(screen.getByRole("textbox", { name: "Budget" }))).toBe("Other tab budget"));
  });
});
