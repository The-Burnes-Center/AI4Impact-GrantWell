import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { signedInAs } from "../test/amplify";
import { instance } from "../test/instance";
import AuthPanel from "./auth/AuthPanel";
import StateSiteNotice from "./StateSiteNotice";

const colorado = { state: "CO", url: "https://colorado.grantwell.us", logo: "/images/state-sites/co.svg" };

beforeEach(() => {
  instance.SUPPORTED_STATES = [
    { code: "CO", name: "Colorado" },
    { code: "MA", name: "Massachusetts" },
  ];
  instance.STATE_SITES = [colorado];
});

const signUpForm = () => screen.getByRole("form", { name: "Create account form" });

describe("signing up for a state with its own site", () => {
  it("asks for the state first", async () => {
    const user = userEvent.setup();
    render(<AuthPanel onAuthenticated={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(screen.getByLabelText(/^State/).compareDocumentPosition(screen.getByLabelText(/Email address/))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("sends the user there with their email instead of creating an account here", async () => {
    const user = userEvent.setup();
    render(<AuthPanel onAuthenticated={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await user.selectOptions(screen.getByLabelText(/^State/), "CO");
    await user.type(screen.getByLabelText(/Email address/), "pat@example.org");

    expect(screen.getByText(/We’ll take you there to create your account\./)).toHaveTextContent(
      "Colorado has its own GrantWell. We’ll take you there to create your account.",
    );
    const link = within(signUpForm()).getByRole("link", { name: "Continue to GrantWell Colorado" });
    expect(link).toHaveAttribute("href", "https://colorado.grantwell.us/#sign-up=&email=pat%40example.org");
    expect(link).not.toHaveAttribute("target");
    expect(link).toHaveAccessibleDescription("Colorado has its own GrantWell. We’ll take you there to create your account.");
    expect(within(signUpForm()).queryByRole("button", { name: "Create account" })).toBeNull();
    expect(document.getElementById("signup-password-input")).toBeNull();
    expect(document.getElementById("confirm-password-input")).toBeNull();
    expect(screen.queryByText(/Choose your state to see federal grants/)).toBeNull();
  });

  it("brings the password fields back for a state without its own site", async () => {
    const user = userEvent.setup();
    render(<AuthPanel onAuthenticated={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await user.selectOptions(screen.getByLabelText(/^State/), "CO");
    await user.selectOptions(screen.getByLabelText(/^State/), "MA");

    expect(within(signUpForm()).getByRole("button", { name: "Create account" })).toBeInTheDocument();
    expect(document.getElementById("signup-password-input")).not.toBeNull();
    expect(screen.queryByText(/has its own GrantWell/)).toBeNull();
    expect(screen.getByLabelText(/^State/)).toHaveAccessibleDescription(
      "Choose your state to see federal grants plus state-specific grants for that state.",
    );
  });
});

describe("arriving from a hand-off", () => {
  it("opens Create account with the email filled in, then clears the fragment", async () => {
    window.history.replaceState(null, "", "/#sign-up=&email=pat%40example.org");
    render(<AuthPanel onAuthenticated={() => {}} />);

    expect(screen.getByLabelText(/Email address/)).toHaveValue("pat@example.org");
    expect(signUpForm()).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe(""));
  });

  it("opens sign-in when the page has no hand-off", () => {
    window.history.replaceState(null, "", "/");
    render(<AuthPanel onAuthenticated={() => {}} />);
    expect(screen.getByRole("form", { name: /sign in/i })).toBeInTheDocument();
  });
});

describe("corner card for existing users of that state", () => {
  beforeEach(() => sessionStorage.clear());

  it("says when their work moves, without taking focus, until they press Got it for the session", async () => {
    signedInAs({ "custom:state": "CO" });
    const user = userEvent.setup();
    const before = document.activeElement;
    const { unmount } = render(<StateSiteNotice />);

    const card = await screen.findByRole("complementary", { name: "Colorado now has its own GrantWell" });
    expect(card).toHaveTextContent(
      "By January 31, we’ll bring your chats and applications over to GrantWell Colorado. Keep using this site as usual until then.",
    );
    expect(document.activeElement).toBe(before);
    expect(document.documentElement).toHaveClass("gw-state-site-card-open");
    const visit = within(card).getByRole("link", { name: "Visit GrantWell Colorado (opens in new tab)" });
    expect(visit).toHaveAttribute("href", "https://colorado.grantwell.us");
    expect(visit).toHaveAttribute("target", "_blank");
    expect(within(card).getAllByRole("button")).toHaveLength(1);

    await user.click(within(card).getByRole("button", { name: "Got it" }));
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(document.documentElement).not.toHaveClass("gw-state-site-card-open");
    unmount();
    render(<StateSiteNotice />);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("shows the state's mark as decoration", async () => {
    signedInAs({ "custom:state": "CO" });
    render(<StateSiteNotice />);
    const card = await screen.findByRole("complementary");
    expect(card.querySelector("img")).toHaveAttribute("alt", "");
  });

  it("stays away for users of other states", async () => {
    signedInAs({ "custom:state": "MA" });
    render(<StateSiteNotice />);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});
