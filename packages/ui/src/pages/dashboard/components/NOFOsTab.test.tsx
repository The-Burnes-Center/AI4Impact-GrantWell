import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { NOFO } from "../../../common/types/nofo";
import { renderApp, testApiClient } from "../../../test/render";
import { stubMatchMedia } from "../../../test/stub-match-media";
import { CARD_LIST_QUERY } from "../../../hooks/use-media-query";
import { json, stubFetch } from "../../../test/fetch-routes";
import NOFOsTab from "./NOFOsTab";

const deployment = vi.hoisted(() => ({ single: null as { code: string; name: string } | null }));
vi.mock("../../../common/states", async (original) => ({
  ...(await original<typeof import("../../../common/states")>()),
  get SINGLE_STATE() {
    return deployment.single;
  },
}));

const nofo = (id: number, name: string, scope: NOFO["scope"], state: string | null = null): NOFO => ({
  id,
  name,
  status: "active",
  scope,
  state,
});
const NOFOS = [nofo(1, "Ma Grant", "state", "MA"), nofo(2, "Federal Grant", "federal"), nofo(3, "Old Grant", null)];

function renderTab() {
  return renderApp(
    <NOFOsTab
      nofos={NOFOS}
      searchQuery=""
      apiClient={testApiClient()}
      updateNofos={vi.fn()}
      uploadNofoModalOpen={false}
      setUploadNofoModalOpen={vi.fn()}
      addNotification={vi.fn()}
      isStateAdmin
      userState="MA"
    />
  );
}

const pinnable = () =>
  NOFOS.filter((n) => screen.queryByRole("button", { name: `Pin grant ${n.name}` })).map((n) => n.name);

describe("NOFOsTab row actions for a state admin", () => {
  it("only offer edits on the admin's own state grants on a multi-state deployment", () => {
    deployment.single = null;
    renderTab();
    expect(pinnable()).toEqual(["Ma Grant"]);
    expect(screen.queryByRole("button", { name: "More actions for Old Grant" })).not.toBeInTheDocument();
  });

  it("offer edits on every grant on a single-state deployment, keeping the state actions on federal ones", async () => {
    deployment.single = { code: "MA", name: "Massachusetts" };
    const { user } = renderTab();
    expect(pinnable()).toEqual(["Ma Grant", "Federal Grant", "Old Grant"]);

    await user.click(screen.getByRole("button", { name: "More actions for Federal Grant" }));
    for (const item of ["Edit", "Delete", "State guidance"]) {
      expect(screen.getByRole("menuitem", { name: item })).toBeInTheDocument();
    }
  });
});

describe("NOFOsTab on a phone", () => {
  it("lists grants as cards with the type, deadline and the same row actions", () => {
    deployment.single = null;
    stubMatchMedia((query) => query === CARD_LIST_QUERY);
    try {
      renderTab();
      expect(screen.queryByRole("table")).toBeNull();
      const cards = within(screen.getByRole("list", { name: "Grants" })).getAllByRole("listitem");
      expect(cards.map((c) => within(c).getByRole("heading", { level: 4 }).textContent)).toEqual(["Ma Grant", "Federal Grant", "Old Grant"]);
      expect([...cards[0].querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Type", "Deadline"]);
      expect(within(cards[0]).getByRole("button", { name: "Pin grant Ma Grant" })).toBeInTheDocument();
      expect(pinnable()).toEqual(["Ma Grant"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("NOFOsTab edit dialog", () => {
  const grant: NOFO = { id: 7, name: "Bridge Grant", status: "active", grantType: "federal", isRolling: false, expirationDate: "2026-12-31" };

  function renderEditor() {
    deployment.single = null;
    let rows = [grant];
    const updateNofos = vi.fn((updater: (nofos: NOFO[]) => NOFO[]) => { rows = updater(rows); });
    const addNotification = vi.fn();
    const view = renderApp(
      <NOFOsTab
        nofos={[grant]}
        searchQuery=""
        apiClient={testApiClient()}
        updateNofos={updateNofos}
        uploadNofoModalOpen={false}
        setUploadNofoModalOpen={vi.fn()}
        addNotification={addNotification}
      />
    );
    return { ...view, addNotification, rows: () => rows };
  }

  async function openEditor(user: ReturnType<typeof renderApp>["user"]) {
    await user.click(screen.getByRole("button", { name: "More actions for Bridge Grant" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
  }

  it("saves every changed field in one request", async () => {
    const net = stubFetch({ "POST /s3-nofo-status": json({ message: "ok" }) });
    const { user, rows } = renderEditor();
    await openEditor(user);
    await user.selectOptions(screen.getByLabelText("Status"), "archived");
    await user.selectOptions(screen.getByLabelText("Grant type"), "state");
    await user.clear(screen.getByLabelText("Deadline"));
    await user.click(screen.getByRole("checkbox", { name: /Rolling grant/ }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(net.to("POST /s3-nofo-status").map((r) => r.body)).toEqual([
      { nofoName: "Bridge Grant", status: "archived", grantType: "state", expirationDate: null, isRolling: true },
    ]);
    expect(rows()[0]).toMatchObject({ status: "archived", grantType: "state", expirationDate: null, isRolling: true });
  });

  it("shows the server's message when a save fails and puts back the row the server has", async () => {
    const message = "Grant type must be 'federal', 'state', 'quasi', or 'philanthropic'";
    stubFetch({
      "POST /s3-nofo-rename": json({ message: "renamed" }),
      "POST /s3-nofo-status": json({ message }, 400),
      "GET /s3-nofo-bucket-data": json({
        nofoData: [{ name: "Bridge Grant 2026", status: "active", grant_type: "federal", is_rolling: false, expiration_date: "2026-12-31" }],
      }),
    });
    const { user, addNotification, rows } = renderEditor();
    await openEditor(user);
    await user.clear(screen.getByLabelText("Grant name"));
    await user.type(screen.getByLabelText("Grant name"), "Bridge Grant 2026");
    await user.selectOptions(screen.getByLabelText("Status"), "archived");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(addNotification).toHaveBeenCalledWith("error", message);
    expect(rows()).toEqual([
      expect.objectContaining({ id: 7, name: "Bridge Grant 2026", status: "active", grantType: "federal", expirationDate: "2026-12-31" }),
    ]);
  });
});

describe("adding a grant", () => {
  async function upload(grantDetailsSaved?: boolean) {
    const net = stubFetch({
      "POST /admin/grant-upload-url": json({ signedUrl: "https://s3.test/put", ...(grantDetailsSaved && { grantDetailsSaved }) }),
      "PUT /put": new Response(null, { status: 200 }),
      "POST /s3-nofo-status": json({ message: "ok" }),
    });
    const { user } = renderApp(
      <NOFOsTab
        nofos={[]}
        searchQuery=""
        apiClient={testApiClient()}
        updateNofos={vi.fn()}
        uploadNofoModalOpen
        setUploadNofoModalOpen={vi.fn()}
        addNotification={vi.fn()}
        isStateAdmin={false}
        userState="MA"
      />
    );
    await user.upload(screen.getByLabelText("Select file"), new File(["%PDF"], "grant.pdf", { type: "application/pdf" }));
    await user.clear(screen.getByLabelText("Grant name"));
    await user.type(screen.getByLabelText("Grant name"), "Bridge Grant");
    await user.selectOptions(screen.getByLabelText(/Grant type/), "quasi");
    await user.selectOptions(screen.getByLabelText(/Category/), "Energy");
    await user.type(screen.getByLabelText("Agency"), "DOER");
    await user.click(screen.getByRole("button", { name: "Upload grant" }));
    return net;
  }

  it("sends the grant's type, category and agency with the upload, and nothing after it", async () => {
    const net = await upload(true);
    expect(net.to("POST /admin/grant-upload-url").map((r) => r.body)).toEqual([
      { fileName: "Bridge Grant/NOFO-File-PDF", fileType: "application/pdf", scope: "federal", grantType: "quasi", category: "Energy", agency: "DOER" },
    ]);
    expect(net.to("PUT /put")).toHaveLength(1);
    expect(net.to("POST /s3-nofo-status")).toEqual([]);
  });

  it("saves them after the upload when the API ignored them", async () => {
    const net = await upload();
    expect(net.to("POST /s3-nofo-status").map((r) => r.body)).toEqual([
      { nofoName: "Bridge Grant", status: "active", grantType: "quasi", category: "Energy", agency: "DOER" },
    ]);
  });
});
