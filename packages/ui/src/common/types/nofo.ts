import { stateNameFromCode } from "../states";
import type { RawNOFOData } from "./document";

export type GrantTypeId = "federal" | "state" | "quasi" | "philanthropic";

/**
 * An admin-authored questionnaire question layered onto a state NOFO, for grants whose document
 * doesn't spell out the questions an agency wants applicants to answer. `id` is server-controlled
 * (`custom_<uuid>`) and may be omitted when adding a new question.
 */
export interface CustomQuestion {
  id?: string;
  question: string;
  helpText?: string;
}

/**
 * Advisory flag on a live grant that auto-published with an incomplete extraction
 * (1-2 sections missing). The grant is active; the flag marks it for optional review.
 */
export interface ReviewFlag {
  reason: string;
  missingCategories: string[];
  /** Names the parts of the grant text that could not be read. */
  missingParts?: string;
  flaggedAt?: string;
}

/** A grant to choose: its name and the identifier its pages use ("Bridge Grant/"). */
export interface GrantOption {
  label: string;
  value: string;
}

export interface NOFO {
  id: number;
  name: string;
  status: "active" | "archived";
  isPinned?: boolean;
  isRolling?: boolean;
  expirationDate?: string | null;
  grantType?: GrantTypeId | null;
  /** Authorization scope: "federal" (all states) or "state" (owned by `state`). */
  scope?: "federal" | "state" | null;
  /** Two-letter state code this NOFO belongs to when `scope === "state"`. */
  state?: string | null;
  /** Federal NOFO this row was forked from, when created by "promote to state copy". */
  promotedFrom?: string | null;
  agency?: string | null;
  category?: string | null;
  processingStatus?: string | null;
  reviewFlag?: ReviewFlag | null;
  createdAt?: string | null;
  /** Set when the pipeline finished; drives the "recently finished" state in the Processing tab. */
  processingCompletedAt?: string | null;
  /** How the pipeline finished: "published" (live) or "needs_review" (failed/quarantined). */
  processingOutcome?: "published" | "needs_review" | null;
}

/** A row of the grant list as the API sends it; `id` is the row's place in the list. */
export function toNofo(raw: RawNOFOData, id: number): NOFO {
  return {
    id,
    name: raw.name,
    // Grants still being processed carry other statuses; the dashboard reads them.
    status: (raw.status || "active") as NOFO["status"],
    isPinned: raw.isPinned || false,
    isRolling: raw.is_rolling || false,
    expirationDate: raw.expiration_date || null,
    grantType: (raw.grant_type as GrantTypeId) || null,
    scope: raw.scope === "federal" || raw.scope === "state" ? raw.scope : null,
    state: raw.state ? String(raw.state).toUpperCase() : null,
    promotedFrom: raw.promoted_from || null,
    agency: raw.agency || null,
    category: raw.category || null,
    createdAt: raw.created_at || null,
    processingStatus: raw.processing_status ?? null,
    processingCompletedAt: raw.processing_completed_at ?? null,
    processingOutcome: raw.processing_outcome ?? null,
    reviewFlag: raw.review_flag
      ? {
          reason: raw.review_flag.reason,
          missingCategories: raw.review_flag.missingCategories ?? [],
          missingParts: raw.review_flag.missingParts,
          flaggedAt: raw.review_flag.flaggedAt,
        }
      : null,
  };
}

/**
 * Title to show for a NOFO, and the state whose ownership should render as a badge beside it.
 *
 * "Promote to state copy" has to suffix the copy's name — `nofo_name` is the table's partition key,
 * so the fork cannot share its parent's name. That suffix is storage bookkeeping, not something to
 * read in a title cell, so strip it here and let the caller render the state as a badge.
 */
export function nofoDisplayName(nofo: Pick<NOFO, "name" | "scope" | "state" | "promotedFrom">): {
  title: string;
  stateBadge: string | null;
} {
  const stateName = nofo.scope === "state" && nofo.state ? stateNameFromCode(nofo.state) : undefined;
  if (!stateName) return { title: nofo.name, stateBadge: null };

  const suffix = ` (${stateName})`;
  const title = nofo.promotedFrom && nofo.name.endsWith(suffix)
    ? nofo.name.slice(0, -suffix.length)
    : nofo.name;
  return { title, stateBadge: stateName };
}

export const GRANT_TYPES: Record<GrantTypeId, { label: string; color: string }> = {
  // Each colour is also the badge text, on an 8% tint of itself (grantTypeTint). Worst case is a
  // hovered grant row (the primary-light tint); these clear 4.5:1 there.
  federal: { label: "Federal", color: "var(--gw-color-category-1)" },
  state: { label: "State", color: "var(--gw-color-category-2)" },
  quasi: { label: "Quasi", color: "var(--gw-color-category-3)" },
  philanthropic: { label: "Philanthropic", color: "var(--gw-color-category-4)" },
};

/** A grant-type colour mixed toward transparent, for badge fills and borders. */
export const grantTypeTint = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;

export const GRANT_CATEGORIES = [
  "Recovery Act",
  "Agriculture",
  "Arts",
  "Business and Commerce",
  "Community Development",
  "Consumer Protection",
  "Disaster Prevention and Relief",
  "Economic Development",
  "Education",
  "Employment, Labor, and Training",
  "Energy",
  "Energy Infrastructure and Critical Mineral and Materials (EICMM)",
  "Environment",
  "Food and Nutrition",
  "Health",
  "Housing",
  "Humanities",
  "Information and Statistics",
  "Infrastructure Investment and Jobs Act",
  "Income Security and Social Services",
  "Law, Justice, and Legal Services",
  "Natural Resources",
  "Opportunity Zone Benefits",
  "Regional Development",
  "Science, Technology, and Other Research and Development",
  "Transportation",
  "Affordable Care Act",
  "Other",
] as const;
