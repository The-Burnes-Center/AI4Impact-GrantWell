import { useState, useEffect } from "react";
import { fetchAuthSession } from "aws-amplify/auth";
import { hasRole, parseRoleClaim } from "../common/helpers/auth-roles";
import { SINGLE_STATE, isSupportedState } from "../common/states";

export interface Identity {
  /** True for a state admin, a moderator or a developer. */
  isAdmin: boolean;
  isDeveloper: boolean;
  isStateAdmin: boolean;
  isModerator: boolean;
  userState: string;
  /** cognito:username, which can differ from `sub`. */
  username: string;
  email: string;
  sub: string;
  roles: string[];
  loading: boolean;
}

const SIGNED_OUT: Identity = {
  isAdmin: false,
  isDeveloper: false,
  isStateAdmin: false,
  isModerator: false,
  userState: "",
  username: "",
  email: "",
  sub: "",
  roles: [],
  loading: false,
};

/** Who is signed in, read from the ID token: roles, state, email and ids. */
export function useIdentity(): Identity {
  const [identity, setIdentity] = useState<Identity>({ ...SIGNED_OUT, loading: true });

  useEffect(() => {
    let cancelled = false;

    const read = async (): Promise<Identity> => {
      try {
        const session = await fetchAuthSession();
        const payload = session.tokens?.idToken?.payload ?? {};
        const roles = parseRoleClaim(payload["custom:role"]);
        const claimedState = String(payload["custom:state"] || "").trim().toUpperCase();
        // An old full name or a state this deployment dropped counts as no state, as on the server.
        const userState = SINGLE_STATE?.code || (isSupportedState(claimedState) ? claimedState : "");
        const isDeveloper = hasRole(roles, "Developer");
        const isModeratorRole = hasRole(roles, "Moderator");
        // An admin's authority is their state; with none they have no admin access.
        const isStateAdminRole = hasRole(roles, "Admin") && !!userState;
        return {
          isAdmin: isStateAdminRole || isDeveloper || isModeratorRole,
          isDeveloper,
          isStateAdmin: isStateAdminRole && !isDeveloper && !isModeratorRole,
          isModerator: isModeratorRole && !isDeveloper,
          userState,
          username: String(payload["cognito:username"] || "").trim(),
          email: typeof payload.email === "string" ? payload.email : "",
          sub: typeof payload.sub === "string" ? payload.sub : "",
          roles,
          loading: false,
        };
      } catch {
        return SIGNED_OUT;
      }
    };

    read().then((next) => {
      if (!cancelled) setIdentity(next);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  return identity;
}
