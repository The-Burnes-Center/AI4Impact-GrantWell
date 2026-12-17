import { useEffect, useState } from "react";
import "../styles/state-site-notice.css";
import { stateSiteFor, stateSiteName } from "../common/state-sites";
import { useIdentity } from "../hooks/use-identity";
import { STORAGE_KEYS } from "../common/storage-keys";
import StateSiteLink from "./StateSiteLink";

const DISMISSED_KEY = STORAGE_KEYS.stateSiteNoticeDismissed;
const OPEN_CLASS = "gw-state-site-card-open";

const wasDismissed = () => {
  try {
    return sessionStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
};

/**
 * A corner card for a signed-in user whose state now has its own GrantWell; "Got it" lasts for the
 * browser session. It never takes focus, and while it shows the page scrolls focused items clear of it.
 */
export default function StateSiteNotice() {
  const { userState, loading } = useIdentity();
  const [dismissed, setDismissed] = useState(wasDismissed);
  const site = stateSiteFor(userState);
  const visible = !loading && !!site && !dismissed;

  useEffect(() => {
    if (!visible) return;
    document.documentElement.classList.add(OPEN_CLASS);
    return () => document.documentElement.classList.remove(OPEN_CLASS);
  }, [visible]);

  if (!visible) return null;

  const name = stateSiteName(site);
  const dismiss = () => {
    try {
      sessionStorage.setItem(DISMISSED_KEY, "1");
    } catch {
      // Still hidden for this page.
    }
    setDismissed(true);
  };

  return (
    <aside className="state-site-card" aria-labelledby="state-site-card-title">
      {site.logo && <img src={site.logo} alt="" className="state-site-card__mark" />}
      <div className="state-site-card__body">
        <p className="state-site-card__title" id="state-site-card-title">
          {name} now has its own GrantWell
        </p>
        <p className="state-site-card__text">
          By January 31, we’ll bring your chats and applications over to GrantWell {name}. Keep using this site as
          usual until then.
        </p>
        <div className="state-site-card__actions">
          <button type="button" className="gw-btn gw-btn--primary" onClick={dismiss}>
            Got it
          </button>
          <StateSiteLink site={site} className="gw-btn gw-btn--secondary state-site-card__visit">
            Visit GrantWell {name}
          </StateSiteLink>
        </div>
      </div>
    </aside>
  );
}
