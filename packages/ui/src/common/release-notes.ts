import notes from "../../RELEASE_NOTES.md?raw";
import { filterNotes, parseReleaseNotes, type ReleaseEntry } from "./release-notes-parse";
import { RELEASE_NOTE_CONDITIONS } from "./instance";

/** This deployment's releases, newest first, without the lines its configuration rules out. */
export const RELEASES: ReleaseEntry[] = parseReleaseNotes(filterNotes(notes, RELEASE_NOTE_CONDITIONS));
export const LATEST_RELEASE: ReleaseEntry | null = RELEASES[0] ?? null;
