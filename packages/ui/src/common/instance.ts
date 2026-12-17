import { Branding, defaultBranding } from "./branding";
import { resolveHome, type ResolvedHome } from "./home-copy";
import { noteConditions } from "./release-notes-parse";

export interface UsState {
  code: string;
  name: string;
}

/** Core resolves the defaults at synth (see seo-files.ts). */
export interface Seo {
  indexable: boolean;
  title: string;
  description: string;
  ogImage?: { path: string; alt: string };
}

/** A state with its own GrantWell site, on a multi-state deployment. */
export interface StateSite {
  state: string;
  url: string;
  /** Site-root path of the state's mark; decorative. */
  logo?: string;
}

/** Core's ProfileForm, staged as is. */
export interface ApplicantType {
  name: string;
  organization: "entity" | "name" | "none";
  location: boolean;
  defaultRole?: string;
}

export interface ProfileForm {
  title: string;
  lead: string;
  applicantTypes: ApplicantType[];
  entities?: { label: string; choices: string[] };
  locations?: { label: string; all: string; choices: string[] };
}

interface StagedInstance {
  stage: "prod" | "dev";
  siteUrl: string;
  seo: Seo;
  branding: Branding;
  states: UsState[];
  usStates?: UsState[];
  mfaDeadline?: string;
  mfaRequired?: true;
  emailDigest?: false;
  turnstile?: false;
  tenancy?: "single";
  mfa?: "off";
  regions?: string[];
  profileForm?: ProfileForm;
  stateSites?: StateSite[];
}

// Written by core's UserInterface construct at synth; absent in standalone builds (neutral fallback).
const staged = Object.values(
  import.meta.glob<StagedInstance>("./generated/instance.json", {
    eager: true,
    import: "default",
  })
)[0];

export const activeBranding: Branding = staged?.branding ?? defaultBranding;
export const SUPPORTED_STATES: readonly UsState[] = staged?.states ?? [];
/** Every state, DC and territory: what a user's state may be (core's lib/config/us-states.ts). */
export const US_STATES: readonly UsState[] = staged?.usStates ?? SUPPORTED_STATES;
/** Analytics runs on prod deployments only. */
export const IS_PROD: boolean = staged?.stage === "prod";
export const SEO_TITLE: string = staged?.seo?.title ?? activeBranding.appName;
/** Epoch ms from which the app requires MFA; null when this deployment sets no deadline. */
export const MFA_DEADLINE_ISO: string | null = staged?.mfaDeadline ?? null;
/** The user pool requires MFA, so the app does too, deadline or not. */
export const MFA_REQUIRED: boolean = staged?.mfaRequired === true;
/** False on deployments without SES: no digest emails, so no digest settings. */
export const EMAIL_DIGEST: boolean = staged?.emailDigest !== false;
/** False when the deployment runs without the Cloudflare Turnstile bot check. */
export const TURNSTILE_ENABLED: boolean = staged?.turnstile !== false;
/** A single-state deployment's state: every user belongs to it and no state is ever chosen. */
export const SINGLE_STATE: UsState | null = staged?.tenancy === "single" ? staged.states[0] ?? null : null;
/** The public home page's layout and copy, defaults filled in. */
export const HOME: ResolvedHome = resolveHome(activeBranding, SINGLE_STATE?.name ?? null);
/** False when the deployment turns MFA off: no setup prompt, no two-step settings, no resets. */
export const MFA_ENABLED: boolean = staged?.mfa !== "off";
/** The Region question's choices; empty when the deployment asks none. */
export const REGIONS: readonly string[] = staged?.regions ?? [];
/** The structured profile step; null when the deployment asks Department / Organization / Role. */
export const PROFILE_FORM: ProfileForm | null = staged?.profileForm ?? null;
/** States whose sign-up happens on their own site; empty unless the deployment lists some. */
export const STATE_SITES: readonly StateSite[] = staged?.stateSites ?? [];
/** What this deployment has switched on, for the conditions in RELEASE_NOTES.md. */
export const RELEASE_NOTE_CONDITIONS = noteConditions(staged);
export const MFA_DEADLINE: number | null = MFA_DEADLINE_ISO ? Date.parse(MFA_DEADLINE_ISO) : null;
