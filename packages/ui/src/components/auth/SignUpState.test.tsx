import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { auth } from "../../test/amplify";
import { instance } from "../../test/instance";
import AuthPanel from "./AuthPanel";

const PASSWORD = "Str0ng!Passw0rd";
const signUpForm = () => screen.getByRole("form", { name: "Create account form" });

beforeEach(() => {
  sessionStorage.clear();
  auth.signUp.mockResolvedValue({ nextStep: { signUpStep: "CONFIRM_SIGN_UP" } });
  auth.confirmSignUp.mockResolvedValue({ nextStep: { signUpStep: "DONE" } });
});

async function fillSignUp(user: ReturnType<typeof userEvent.setup>) {
  render(<AuthPanel onAuthenticated={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Create account" }));
  await user.type(screen.getByLabelText(/Email address/), "pat@example.org");
  await user.type(document.getElementById("signup-password-input")!, PASSWORD);
  await user.type(document.getElementById("confirm-password-input")!, PASSWORD);
}

describe("a user's state at sign-up", () => {
  it("is required, from every US state", async () => {
    const user = userEvent.setup();
    await fillSignUp(user);
    const state = screen.getByLabelText(/^State/);
    expect(state).toBeRequired();
    expect(screen.getByRole("option", { name: "Texas" })).toBeInTheDocument();

    await user.click(within(signUpForm()).getByRole("button", { name: "Create account" }));
    expect((await screen.findAllByText("Select your state.")).length).toBeGreaterThan(0);
    expect(state).toHaveAttribute("aria-invalid", "true");
    expect(auth.signUp).not.toHaveBeenCalled();
  });

  it("goes with the sign-up and the confirmation", async () => {
    const user = userEvent.setup();
    await fillSignUp(user);
    await user.selectOptions(screen.getByLabelText(/^State/), "TX");
    await user.click(within(signUpForm()).getByRole("button", { name: "Create account" }));

    await screen.findByLabelText(/Verification code/);
    expect(auth.signUp.mock.calls[0][0].options.clientMetadata).toMatchObject({ state: "TX" });
    expect(screen.queryByLabelText(/^State/)).toBeNull();
    await user.type(screen.getByLabelText(/Verification code/), "123456");
    await user.click(screen.getByRole("button", { name: "Verify email" }));
    await waitFor(() => expect(auth.confirmSignUp).toHaveBeenCalled());
    expect(auth.confirmSignUp.mock.calls[0][0].options.clientMetadata).toEqual({ state: "TX" });
  });

  it("is asked again at confirmation when this browser lost it, without states that have their own site", async () => {
    instance.SUPPORTED_STATES = [{ code: "CO", name: "Colorado" }, { code: "MA", name: "Massachusetts" }];
    instance.STATE_SITES = [{ state: "CO", url: "https://colorado.grantwell.us" }];
    auth.signIn.mockRejectedValue(Object.assign(new Error("User is not confirmed."), { name: "UserNotConfirmedException" }));
    const user = userEvent.setup();
    render(<AuthPanel onAuthenticated={() => {}} />);
    await user.type(screen.getByLabelText(/Email address/), "pat@example.org");
    const signInForm = screen.getByRole("form", { name: /sign in/i });
    await user.type(within(signInForm).getByLabelText(/Password/), PASSWORD);
    await user.click(within(signInForm).getByRole("button", { name: "Sign in" }));

    const state = await screen.findByLabelText(/^State/);
    expect(screen.queryByRole("option", { name: "Colorado" })).toBeNull();
    await user.type(screen.getByLabelText(/Verification code/), "123456");
    await user.click(screen.getByRole("button", { name: "Verify email" }));
    expect((await screen.findAllByText("Select your state.")).length).toBeGreaterThan(0);
    expect(auth.confirmSignUp).not.toHaveBeenCalled();

    await user.selectOptions(state, "MA");
    await user.click(screen.getByRole("button", { name: "Verify email" }));
    await waitFor(() => expect(auth.confirmSignUp).toHaveBeenCalled());
    expect(auth.confirmSignUp.mock.calls[0][0].options.clientMetadata).toEqual({ state: "MA" });
  });

  it("is never asked on a single-state deployment", async () => {
    instance.SINGLE_STATE = { code: "MA", name: "Massachusetts" };
    const user = userEvent.setup();
    await fillSignUp(user);
    expect(screen.queryByLabelText(/^State/)).toBeNull();
    await user.click(within(signUpForm()).getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(auth.signUp).toHaveBeenCalled());
  });
});
