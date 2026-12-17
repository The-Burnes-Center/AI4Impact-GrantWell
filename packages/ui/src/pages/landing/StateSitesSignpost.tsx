import { STATE_SITES } from "../../common/instance";
import { stateSiteName } from "../../common/state-sites";

const Arrow = () => (
  <svg className="mk-state-sites__arrow" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
);

/** On a multi-state site's home: where the states with their own GrantWell are, and a welcome for everyone else. */
export default function StateSitesSignpost({ onGetStarted }: { onGetStarted: () => void }) {
  if (!STATE_SITES.length) return null;
  const all = STATE_SITES.map(stateSiteName);
  const names = all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}` : all[0];

  return (
    <section className="mk-state-sites" aria-labelledby="state-sites-title">
      <div className="mk-state-sites__card">
        <div className="mk-state-sites__main">
          <div className="mk-state-sites__intro">
            <h2 className="mk-state-sites__title" id="state-sites-title">
              GrantWell now runs in {names}
            </h2>
            <p className="mk-state-sites__text">
              {STATE_SITES.length > 1 ? "Each has" : "It has"} its own site with state grants alongside federal ones.
            </p>
          </div>
          <ul className="mk-state-sites__list">
            {STATE_SITES.map((site) => (
              <li key={site.state}>
                <a className="mk-state-sites__link" href={site.url}>
                  {site.logo && <img className="mk-state-sites__mark" src={site.logo} alt="" />}
                  <span className="mk-state-sites__label">
                    <span className="mk-state-sites__name">{stateSiteName(site)}</span>{" "}
                    <span className="mk-state-sites__host">{new URL(site.url).host}</span>
                  </span>
                  <Arrow />
                </a>
              </li>
            ))}
          </ul>
        </div>
        <div className="mk-state-sites__welcome">
          <p>
            <strong>Working anywhere else in the U.S.?</strong> GrantWell is ready for you right here.
          </p>
          <button type="button" className="gw-btn gw-btn--primary mk-state-sites__start" onClick={onGetStarted}>
            Get started
            <Arrow />
          </button>
        </div>
      </div>
    </section>
  );
}
