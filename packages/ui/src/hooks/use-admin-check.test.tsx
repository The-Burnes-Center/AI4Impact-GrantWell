import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { signedInAs } from "../test/amplify";
import { instance } from "../test/instance";
import { useAdminCheck } from "./use-admin-check";

const check = async () => {
  const { result } = renderHook(() => useAdminCheck());
  await waitFor(() => expect(result.current.loading).toBe(false));
  return result.current;
};

describe("useAdminCheck", () => {
  it("makes an Admin with a supported state that state's admin", async () => {
    signedInAs({ "custom:role": '["Admin"]', "custom:state": "ma" });
    expect(await check()).toMatchObject({ isAdmin: true, isStateAdmin: true, isModerator: false, userState: "MA" });
  });

  it("gives an Admin with no state, an old full name or a dropped state no admin access", async () => {
    for (const state of [undefined, "Massachusetts", "TX"]) {
      signedInAs({ "custom:role": '["Admin"]', "custom:state": state });
      expect(await check(), String(state)).toMatchObject({ isAdmin: false, isStateAdmin: false, userState: "" });
    }
  });

  it("makes a Moderator an admin of every state", async () => {
    signedInAs({ "custom:role": '["Moderator"]' });
    expect(await check()).toMatchObject({ isAdmin: true, isModerator: true, isStateAdmin: false });
  });

  it("makes any Admin on a single-state deployment that state's admin", async () => {
    instance.SINGLE_STATE = { code: "MA", name: "Massachusetts" };
    signedInAs({ "custom:role": '["Admin"]' });
    expect(await check()).toMatchObject({ isAdmin: true, isStateAdmin: true, userState: "MA" });
  });
});
