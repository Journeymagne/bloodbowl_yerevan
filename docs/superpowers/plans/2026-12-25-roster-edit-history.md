# Roster Edit History Implementation Plan

**Goal:** every change a person makes to a team's roster is kept by the server, and an administrator reads the
history on the team's page of the administration. Nothing that was allowed is refused.

**Architecture:** a pure function compares the roster before and after a write and names what differs; the write puts
one row with that list into `team_roster_edits` in its own transaction; the administration reads the rows by pages.

**Spec:** `docs/superpowers/specs/2026-10-14-redesign-design.md`, decision 5 (coaches are trusted, the journal keeps
every change).

## Decisions

- One row per write, with the author, whether it came through the administration, the time and the changes. A write that
  changes nothing leaves no row.
- Kept: a save of the roster (`PATCH /api/teams/:id`, `PATCH /api/admin/teams/:id`), a player's death and its undo, the
  treasury entry by hand, the administrator's treasury fix, and an SPP edit outside the match while one is on. The reason
  of a treasury entry stays in the treasury's history.
- Not kept: what the site writes itself (the treasury spent before a match, a finished match and its undo, a finals bye, the season's closing). Those have
  records of their own.
- The history starts empty on the day migration 026 is applied; earlier edits are not guessed.
- A text is cut to 100 characters and a list to 20 items (with the number left out), so a row stays small.
- The comparison covers every field a stored roster and a stored player have; a test changes them one by one. Fields
  derived from others are left out by name.
- A player who joins is compared with a new player of his position, so what he came with is said too.
- Only administrators read it: 401, 403 and 404 as on the other routes of the administration.

## Global constraints

- The migration only adds. Words go through `t()` in EN and RU. Functions up to 80 lines, files up to 600.

## Tasks

- [x] `src/domain/roster/changes.mjs`: `rosterChanges(before, after, { left, joined })`; `test/roster-changes.test.mjs`.
- [x] `026_team_roster_edits.sql`, `server/api/roster-edits.mjs`: `recordRosterEdit`, `readRosterEdits`; the five
  writers; `test/roster-edits-api.test.mjs`. `START_EMPTY` of the rehearsal names the table.
- [x] `GET /api/admin/teams/:id/edits?before=&limit=` → `{ edits, next, since }`.
- [x] The card «Edit history» under the administrator's cards: closed until asked, by pages, with «Refresh»;
  `test/admin-edits.test.mjs`; the mock's answer.
- [x] `docs/project-context.md`; the full checks; an independent review.

## Review focus

- A stored roster of an older shape: the save must not fail in the comparison nor name changes nobody made.
- Two edits written in the same millisecond: a page neither skips nor repeats one.
- The author's account deleted: the row stays and says the author is gone.
- A write refused or rolled back leaves no row.
- Another administrator's visit, or a visit left before the answer: the late answer is not drawn.
