export interface ReleaseEntry {
  version: string;
  /** The entry's markdown, from its `# GrantWell vX.Y.Z` heading up to the next one. */
  markdown: string;
  /** The bullet list under `## Highlights`, or "" when the entry has none. */
  highlights: string;
}

/**
 * What a deployment has switched on, for `<!-- when: name -->` (or `!name`) at the end of a line in
 * RELEASE_NOTES.md. On a heading it covers everything up to the next heading of the same or a higher
 * level; on a bullet, the bullet and its indented lines; on any other line, that line.
 */
export const NOTE_CONDITIONS = ["stateSites", "multiState", "mfa", "emailDigest", "turnstile", "profileForm"] as const;
export type NoteConditions = Record<(typeof NOTE_CONDITIONS)[number], boolean>;

/** The instance fields the conditions read, as core stages them. */
export interface NotesInstance {
  tenancy?: "single";
  mfa?: "off";
  emailDigest?: false;
  turnstile?: false;
  profileForm?: unknown;
  stateSites?: unknown[];
}

export function noteConditions(instance: NotesInstance | undefined): NoteConditions {
  return {
    stateSites: (instance?.stateSites?.length ?? 0) > 0,
    multiState: instance?.tenancy !== "single",
    mfa: instance?.mfa !== "off",
    emailDigest: instance?.emailDigest !== false,
    turnstile: instance?.turnstile !== false,
    profileForm: instance?.profileForm != null,
  };
}

const MARKER = /\s*<!--\s*when:\s*(!?)(\w+)\s*-->\s*$/;

/** Every condition name the notes use, so a test can catch a misspelt one (which would hide its text everywhere). */
export function conditionsIn(md: string): string[] {
  return [...md.matchAll(new RegExp(MARKER.source, "gm"))].map((m) => m[2]);
}

/** The notes with every line whose condition fails removed, and the markers stripped. */
export function filterNotes(md: string, conditions: NoteConditions): string {
  const out: string[] = [];
  let skipHeading = 0;
  let skipBulletIndent = -1;
  for (const line of md.split("\n")) {
    const heading = /^(#{1,6})\s/.exec(line);
    if (skipHeading) {
      if (!heading || heading[1].length > skipHeading) continue;
      skipHeading = 0;
    }
    if (skipBulletIndent >= 0) {
      const indent = /^\s*/.exec(line)![0].length;
      if (line.trim() && indent > skipBulletIndent) continue;
      skipBulletIndent = -1;
    }
    const marker = MARKER.exec(line);
    if (!marker) {
      out.push(line);
      continue;
    }
    const value = (conditions as Record<string, boolean | undefined>)[marker[2]] === true;
    if (value !== (marker[1] === "!")) {
      out.push(line.slice(0, marker.index));
      continue;
    }
    if (heading) skipHeading = heading[1].length;
    else if (/^\s*[-*]\s/.test(line)) skipBulletIndent = /^\s*/.exec(line)![0].length;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

const HEADING = /^# GrantWell v(\d+\.\d+\.\d+)\s*$/gm;

/** Newest first, in file order. Filter the notes first: a marker on a release heading stops it matching. */
export function parseReleaseNotes(md: string): ReleaseEntry[] {
  const starts = [...md.matchAll(HEADING)];
  return starts.map((m, i) => {
    const markdown = md.slice(m.index, starts[i + 1]?.index ?? md.length).trim();
    const section = /^## Highlights\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(markdown);
    return { version: m[1], markdown, highlights: section ? section[1].trim() : "" };
  });
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

const DIALOG_BULLETS = 8;

/**
 * The highlights to show someone who last saw `seen`: every newer release's, newest first, up to the
 * dialog's limit. Someone who has seen none gets the newest release only; "" when nothing is new.
 */
export function unseenHighlights(releases: ReleaseEntry[], seen: string | null): string {
  const unseen = seen === null ? releases.slice(0, 1) : releases.filter((r) => compareVersions(r.version, seen) > 0);
  return unseen
    .flatMap((r) => r.highlights.split("\n").filter(Boolean))
    .slice(0, DIALOG_BULLETS)
    .join("\n");
}
