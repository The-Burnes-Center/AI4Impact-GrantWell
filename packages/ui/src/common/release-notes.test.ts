import { describe, expect, it } from "vitest";
import notes from "../../RELEASE_NOTES.md?raw";
import {
  compareVersions,
  conditionsIn,
  filterNotes,
  NOTE_CONDITIONS,
  noteConditions,
  parseReleaseNotes,
  unseenHighlights,
  type NoteConditions,
} from "./release-notes-parse";
import { version as uiVersion } from "../../package.json";

const ALL_ON = noteConditions({ stateSites: [{}] });
const releases = parseReleaseNotes(filterNotes(notes, ALL_ON));
const everyDeployment: NoteConditions[] = Array.from({ length: 2 ** NOTE_CONDITIONS.length }, (_, bits) =>
  Object.fromEntries(NOTE_CONDITIONS.map((c, i) => [c, Boolean(bits & (1 << i))])) as NoteConditions
);

describe("parseReleaseNotes", () => {
  it("splits on release headings, newest first, and pulls out Highlights", () => {
    const parsed = parseReleaseNotes(
      "# GrantWell v2.0.0\n\nIntro\n\n## Highlights\n\n- A\n- B\n\n## Details\n\nMore\n\n# GrantWell v1.0.0\n\n## Highlights\n\n- C\n"
    );
    expect(parsed.map((r) => r.version)).toEqual(["2.0.0", "1.0.0"]);
    expect(parsed[0].highlights).toBe("- A\n- B");
    expect(parsed[0].markdown).toContain("## Details");
    expect(parsed[0].markdown).not.toContain("v1.0.0");
    expect(parsed[1].highlights).toBe("- C");
  });

  it("gives an entry without Highlights empty highlights", () => {
    expect(parseReleaseNotes("# GrantWell v1.2.3\n\nJust text\n")[0].highlights).toBe("");
  });
});

describe("filterNotes", () => {
  const md = [
    "# GrantWell v2.0.0 <!-- when: stateSites -->",
    "## Highlights",
    "- Two",
    "# GrantWell v1.0.0",
    "Intro with MFA <!-- when: mfa -->",
    "Intro without <!-- when: !mfa -->",
    "## Highlights",
    "- Always",
    "- Email <!-- when: emailDigest -->",
    "  continued",
    "- After",
    "### MFA <!-- when: mfa -->",
    "- Codes",
    "#### Deeper",
    "- Still MFA",
    "### Next",
    "- Kept",
  ].join("\n");
  const off = { ...noteConditions(undefined), mfa: false, emailDigest: false };

  it("drops a release, a section, a bullet with its indented lines, or a line whose condition fails", () => {
    const out = filterNotes(md, off);
    expect(out).not.toMatch(/v2\.0\.0|Two|Intro with MFA|Email|continued|Codes|Deeper|Still MFA/);
    expect(out).toMatch(/Intro without\n/);
    expect(out).toContain("- Always\n- After");
    expect(out).toContain("### Next\n- Kept");
  });

  it("keeps what passes, without the markers", () => {
    const out = filterNotes(md, { ...ALL_ON });
    expect(out).not.toContain("<!--");
    expect(out).toContain("# GrantWell v2.0.0\n");
    expect(out).toContain("- Email\n  continued");
    expect(out).not.toContain("Intro without");
    expect(parseReleaseNotes(out).map((r) => r.version)).toEqual(["2.0.0", "1.0.0"]);
  });

  it("reads conditions from the staged instance", () => {
    expect(noteConditions(undefined)).toEqual({ stateSites: false, multiState: true, mfa: true, emailDigest: true, turnstile: true, profileForm: false });
    expect(noteConditions({ tenancy: "single", mfa: "off", emailDigest: false, turnstile: false, profileForm: {}, stateSites: [] })).toEqual({
      stateSites: false,
      multiState: false,
      mfa: false,
      emailDigest: false,
      turnstile: false,
      profileForm: true,
    });
  });
});

describe("unseenHighlights", () => {
  const rel = (version: string, n: number) => ({ version, markdown: "", highlights: Array.from({ length: n }, (_, i) => `- ${version} ${i}`).join("\n") });
  const list = [rel("3.4.0", 5), rel("3.3.10", 2), rel("3.3.9", 4)];

  it("shows every newer release, newest first, up to eight bullets", () => {
    expect(unseenHighlights(list, "3.3.9")).toBe("- 3.4.0 0\n- 3.4.0 1\n- 3.4.0 2\n- 3.4.0 3\n- 3.4.0 4\n- 3.3.10 0\n- 3.3.10 1");
    expect(unseenHighlights(list, "3.3.2").split("\n")).toHaveLength(8);
  });

  it("shows only the newest release to someone who has seen none", () => {
    expect(unseenHighlights(list, null).split("\n")).toHaveLength(5);
  });

  it("shows nothing when the newest was seen, or a newer one was seen before a rollback", () => {
    expect(unseenHighlights(list, "3.4.0")).toBe("");
    expect(unseenHighlights(list, "3.5.0")).toBe("");
  });

  it("compares versions by number", () => {
    expect(compareVersions("3.3.10", "3.3.9")).toBeGreaterThan(0);
    expect(compareVersions("3.3.9", "3.3.9")).toBe(0);
  });
});

describe("RELEASE_NOTES.md", () => {
  it("lists unique releases newest first, the newest in the current major version", () => {
    const versions = releases.map((r) => r.version);
    for (let i = 1; i < versions.length; i++) expect(compareVersions(versions[i - 1], versions[i]), versions[i]).toBeGreaterThan(0);
    expect(versions[0].split(".")[0]).toBe(uiVersion.split(".")[0]);
  });

  it("only uses known conditions", () => {
    for (const c of conditionsIn(notes)) expect(NOTE_CONDITIONS, c).toContain(c);
  });

  it("gives every deployment's releases a date and Highlights short enough for the dialog", () => {
    for (const conditions of everyDeployment) {
      const visible = parseReleaseNotes(filterNotes(notes, conditions));
      expect(visible.length).toBeGreaterThan(0);
      for (const r of visible) {
        const where = `${r.version} ${JSON.stringify(conditions)}`;
        expect(r.markdown, where).toMatch(/^\*\*Last Updated:\*\* \w+ \d{1,2}, \d{4}$/m);
        const bullets = r.highlights.split("\n").filter(Boolean);
        expect(bullets.length, where).toBeGreaterThan(0);
        expect(bullets.length, where).toBeLessThanOrEqual(8);
        for (const b of bullets) expect(b, where).toMatch(/^- /);
      }
    }
  });

  it("uses the agreed vocabulary", () => {
    for (const word of [/\bNOFOs?\b/i, /\bsessions?\b/i, /\bfree\b/i, /\bCognito\b/, /\bLambda\b/, /\bdrafts\b/i]) {
      expect(notes).not.toMatch(word);
    }
  });
});
