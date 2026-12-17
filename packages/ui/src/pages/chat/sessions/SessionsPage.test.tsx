import { screen } from "@testing-library/react";
import { Route, Routes, useLocation, useNavigate } from "react-router";
import { describe, expect, it } from "vitest";
import { json, stubFetch, type RouteRequest } from "../../../test/fetch-routes";
import { renderApp } from "../../../test/render";
import { NotificationProvider } from "../../../components/notifications/NotificationManager";
import NotificationBar from "../../../components/notifications/NotificationBar";
import SessionsPage from "./SessionsPage";

const CHATS = [{ session_id: "s1", title: "Budget questions", time_stamp: "2026-12-01T15:00:00Z" }];

describe("SessionsPage", () => {
  it("tells the user when a chat could not be deleted", async () => {
    stubFetch({
      "POST /user-session": ({ body }: RouteRequest) =>
        (body as { operation: string }).operation === "delete_session"
          ? json("An unexpected error occurred", 500)
          : json(CHATS),
    });
    const { user } = renderApp(
      <NotificationProvider>
        <NotificationBar />
        <SessionsPage />
      </NotificationProvider>
    );
    await user.click(await screen.findByRole("checkbox", { name: /^Select Budget questions,/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete permanently — 1 chat" }));
    expect(await screen.findByText("Could not delete the selected chat. Please try again.")).toBeInTheDocument();
  });

  it("opens a chat with one history entry, at the chat's own grant", async () => {
    stubFetch({ "POST /user-session": json([{ ...CHATS[0], document_identifier: "Bridge Grant/" }]) });
    function ChatStub() {
      const location = useLocation();
      const navigate = useNavigate();
      return (
        <>
          <p>At {location.pathname + location.search}</p>
          <button type="button" onClick={() => navigate(-1)}>Back</button>
        </>
      );
    }
    const { user } = renderApp(
      <NotificationProvider>
        <Routes>
          <Route path="/chat/sessions" element={<SessionsPage />} />
          <Route path="/chat/:id" element={<ChatStub />} />
        </Routes>
      </NotificationProvider>,
      { route: "/chat/sessions?grant=Other%20Grant" }
    );
    await user.click(await screen.findByRole("button", { name: /^Budget questions,/ }));
    expect(screen.getByText("At /chat/s1?grant=Bridge%20Grant%2F")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "My chats" })).toBeInTheDocument();
  });
});
