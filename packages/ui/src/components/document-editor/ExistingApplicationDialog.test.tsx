import { screen, waitFor, within } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { json, stubFetch, type RouteRequest } from "../../test/fetch-routes";
import { renderApp } from "../../test/render";
import { NotificationProvider } from "../notifications/NotificationManager";
import DocEditorSessions from "./DocEditorSessions";

vi.mock("../../common/helpers/recently-viewed-nofos", () => ({
  addToRecentlyViewed: vi.fn(),
  fetchRecentlyViewed: async (): Promise<never[]> => [],
}));

type Row = { sessionId: string; title: string; documentIdentifier: string; status: string; lastModified: string };

const THIS_YEAR = new Date().getFullYear();
const BROADBAND: Row[] = [
  { sessionId: "old", title: "Application for Broadband/", documentIdentifier: "Broadband/", status: "questionnaire", lastModified: "2025-03-02T15:00:00Z" },
  { sessionId: "new", title: "Fiber plan", documentIdentifier: "Broadband", status: "editing_sections", lastModified: `${THIS_YEAR}-06-07T15:00:00Z` },
];
const OTHER: Row = { sessionId: "t", title: "Transit study", documentIdentifier: "Rural Transit/", status: "project_basics", lastModified: "2026-10-02T00:00:00Z" };

function Probe() {
  const location = useLocation();
  return <p data-testid="location">{location.pathname + location.search}</p>;
}

function setup(rows: Row[], { listFails = false } = {}) {
  const net = stubFetch({
    "GET /s3-nofo-bucket-data": json({ nofoData: [{ name: "Broadband", status: "active" }] }),
    "GET /application-outcomes": json({ outcomes: [] }),
    "POST /user-draft": (req: RouteRequest) => {
      const body = req.body as { operation: string; document_identifier?: string };
      if (body.operation === "add_draft") return json({ session_id: "created" });
      if (!body.document_identifier) return json([...rows, OTHER]);
      if (listFails) return json({ error: "boom" }, 500);
      return json(rows.filter((r) => r.documentIdentifier === body.document_identifier));
    },
  });
  const view = renderApp(
    <NotificationProvider>
      <Routes>
        <Route path="/" element={<DocEditorSessions toolsOpen={false} documentIdentifier={null} />} />
        <Route path="/document-editor/:sessionId" element={<Probe />} />
      </Routes>
    </NotificationProvider>
  );
  return { net, ...view };
}

const adds = (net: ReturnType<typeof stubFetch>) =>
  net.to("POST /user-draft").filter((r) => (r.body as { operation: string }).operation === "add_draft");

async function pickBroadband(user: ReturnType<typeof setup>["user"]) {
  await user.click((await screen.findAllByRole("button", { name: "Create new application" }))[0]);
  const picker = await screen.findByRole("dialog", { name: "Start a new application" });
  await user.click(await within(picker).findByRole("button", { name: "Broadband" }));
}

describe("Starting an application for a grant the user already applied to", () => {
  it("lists both spellings of the grant's applications, newest first and preselected, with step and edit time", async () => {
    const { net, user } = setup(BROADBAND);
    await pickBroadband(user);

    const dialog = await screen.findByRole("dialog", { name: "You already have an application for this grant" });
    expect(dialog).toHaveAccessibleDescription("Open it to pick up where you left off, or start a new one.");
    const group = within(dialog).getByRole("group", { name: "Your applications for this grant" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => r.closest("label")?.textContent)).toEqual([
      "Fiber planSection editor · Edited Jun 7, 11:00 AM",
      "Application for BroadbandQuestionnaire · Edited Mar 2, 2025, 10:00 AM",
    ]);
    expect(radios.map((r) => (r as HTMLInputElement).checked)).toEqual([true, false]);
    expect(adds(net)).toHaveLength(0);
  });

  it("opens the chosen application at its step", async () => {
    const { net, user } = setup(BROADBAND);
    await pickBroadband(user);
    const dialog = await screen.findByRole("dialog", { name: "You already have an application for this grant" });

    await user.click(within(dialog).getByRole("radio", { name: /Application for Broadband/ }));
    await user.click(within(dialog).getByRole("button", { name: "Open application" }));
    expect(await screen.findByTestId("location")).toHaveTextContent("/document-editor/old?step=questionnaire&grant=Broadband%2F");
    expect(adds(net)).toHaveLength(0);
  });

  it("preselects a single application", async () => {
    const { user } = setup([BROADBAND[1]]);
    await pickBroadband(user);
    const dialog = await screen.findByRole("dialog", { name: "You already have an application for this grant" });
    expect(within(dialog).getByRole("radio", { name: /Fiber plan/ })).toBeChecked();
    await user.click(within(dialog).getByRole("button", { name: "Open application" }));
    expect(await screen.findByTestId("location")).toHaveTextContent("/document-editor/new?step=sectionEditor&grant=Broadband");
  });

  it("starts a new application when asked, as before", async () => {
    const { net, user } = setup(BROADBAND);
    await pickBroadband(user);
    const dialog = await screen.findByRole("dialog", { name: "You already have an application for this grant" });
    await user.click(within(dialog).getByRole("button", { name: "Start a new application" }));

    expect(await screen.findByTestId("location")).toHaveTextContent(/^\/document-editor\/[\w-]+\?step=projectBasics&grant=Broadband%2F$/);
    expect(adds(net)).toHaveLength(1);
    expect(adds(net)[0].body).toMatchObject({ document_identifier: "Broadband/" });
  });

  it("starts nothing when the dialog is closed", async () => {
    const { net, user } = setup(BROADBAND);
    await pickBroadband(user);
    const dialog = await screen.findByRole("dialog", { name: "You already have an application for this grant" });
    await user.click(within(dialog).getByRole("button", { name: "Close" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByTestId("location")).toBeNull();
    expect(adds(net)).toHaveLength(0);
  });

  it("creates a new application straight away when there is none for the grant", async () => {
    const { net, user } = setup([]);
    await pickBroadband(user);
    expect(await screen.findByTestId("location")).toHaveTextContent(/step=projectBasics&grant=Broadband%2F$/);
    expect(screen.queryByRole("dialog", { name: /already have an application/ })).toBeNull();
    expect(adds(net)).toHaveLength(1);
  });

  it("creates a new application when the lookup fails", async () => {
    const { net, user } = setup(BROADBAND, { listFails: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await pickBroadband(user);
    expect(await screen.findByTestId("location")).toHaveTextContent(/step=projectBasics&grant=Broadband%2F$/);
    expect(adds(net)).toHaveLength(1);
  });
});
