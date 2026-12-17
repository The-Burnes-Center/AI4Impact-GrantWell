import type { ReactNode } from "react";
import { LuExternalLink } from "react-icons/lu";
import type { StateSite } from "../common/instance";

/** Opens the state's site in a new tab: these users keep working here until their move. */
export default function StateSiteLink({ site, className, children }: { site: StateSite; className?: string; children: ReactNode }) {
  return (
    <a href={site.url} target="_blank" rel="noopener noreferrer" className={className}>
      {children}{" "}
      <span className="visually-hidden">(opens in new tab)</span>
      <LuExternalLink size={14} aria-hidden="true" />
    </a>
  );
}
