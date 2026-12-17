# Release notes

Release notes live in [packages/ui/RELEASE_NOTES.md](packages/ui/RELEASE_NOTES.md). They ship with the web app and appear on its What's new page.

- Each release with new features gets its own entry, newest first, listing only that release's features. A release without one adds no entry, and older entries stay.
- The What's new dialog shows signed-in users the highlights of every entry newer than the last one they saw.
- Every deployment gets the same file. End a line with `<!-- when: name -->` (or `!name`) when it applies only where a feature is switched on: `stateSites`, `multiState`, `mfa`, `emailDigest`, `turnstile` or `profileForm` (see `packages/ui/src/common/release-notes-parse.ts`). On a heading it covers the whole section.
