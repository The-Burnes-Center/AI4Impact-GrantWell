import { useState, useEffect } from "react";
import { fetchAuthSession } from "aws-amplify/auth";
import { hasRole, parseRoleClaim } from "../common/helpers/auth-roles";
import { SINGLE_STATE, SUPPORTED_STATES } from "../common/states";

export function useAdminCheck(): {
  isAdmin: boolean;
  isDeveloper: boolean;
  isStateAdmin: boolean;
  isModerator: boolean;
  userState: string;
  username: string;
  roles: string[];
  loading: boolean;
} {
  const [isAdmin, setIsAdmin] = useState(false);
  const [isDeveloper, setIsDeveloper] = useState(false);
  const [isStateAdmin, setIsStateAdmin] = useState(false);
  const [isModerator, setIsModerator] = useState(false);
  const [userState, setUserState] = useState("");
  const [username, setUsername] = useState("");
  const [roles, setRoles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    const checkAdmin = async () => {
      try {
        const session = await fetchAuthSession();
        const payload = session.tokens?.idToken?.payload ?? {};
        const parsedRoles = parseRoleClaim(payload["custom:role"]);
        const claimedState = String(payload["custom:state"] || "").trim().toUpperCase();
        // An old full name or a state this deployment dropped counts as no state, as on the server.
        const stateClaim = SINGLE_STATE?.code || (SUPPORTED_STATES.some((s) => s.code === claimedState) ? claimedState : "");
        const usernameClaim = String(payload["cognito:username"] || "").trim();
        const hasDeveloperRole = hasRole(parsedRoles, "Developer");
        const hasAdminRole = hasRole(parsedRoles, "Admin");
        const hasModeratorRole = hasRole(parsedRoles, "Moderator");
        // An admin's authority is their state; with none they have no admin access.
        const hasStateAdminRole = hasAdminRole && !!stateClaim;
        if (!cancelled) {
          setRoles(parsedRoles);
          setUserState(stateClaim);
          setUsername(usernameClaim);
          setIsAdmin(hasStateAdminRole || hasDeveloperRole || hasModeratorRole);
          setIsDeveloper(hasDeveloperRole);
          setIsStateAdmin(hasStateAdminRole && !hasDeveloperRole && !hasModeratorRole);
          setIsModerator(hasModeratorRole && !hasDeveloperRole);
        }
      } catch {
        if (!cancelled) {
          setIsAdmin(false);
          setIsDeveloper(false);
          setIsStateAdmin(false);
          setIsModerator(false);
          setUserState("");
          setUsername("");
          setRoles([]);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    checkAdmin();

    return () => {
      cancelled = true;
    };
  }, []);

  return { isAdmin, isDeveloper, isStateAdmin, isModerator, userState, username, roles, loading };
}

export default useAdminCheck;
