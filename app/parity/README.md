# Parity

All apps must be able to do the same things. `shared/config/feature.config.ts` lists every feature and the few gaps
that are allowed. The files here say how each feature is tried, and `bun run check:parity` tries them in the real
interfaces. It fails when an app lacks something, and also when an app no longer lacks a declared gap.

| File | Content | Made by |
|---|---|---|
| `scenario.json` | What a person does and what can then be seen, at least once for each feature | `cmd/parity-scenario.ts` |
| `listing.json` | What the pretend server of each app answers, recorded from the real `ListingUsecase` | `cmd/parity-world.ts` |
| `provider.json` | What both apps say and know about each provider, and how they read what is pasted | `cmd/provider.ts` |
| `setting.json` | What Settings says, and why the desktop helper could not start | `cmd/setting.ts` |
| `report.json` | What every core makes of the same reports, limits and records on the disk | `cmd/report-vector.ts` |
| `section.json` | Where rows and group headers go in each view | `cmd/section.ts` |

Never edit the JSON files. Change the TypeScript and run `bun run parity`, then review the diff. A test fails while they
differ. The exact types of everything below are schemas in `cmd/parity.ts`.

## Players

A player drives one app and tells what it sees. It never says whether that is right: the check decides.

| App | Player | Pretend server |
|---|---|---|
| Web | `cmd/parity-web.test.ts`, on the app assembled as in `app/web/main.test.ts` | `FinderMemory.follow(world)` and `FinderMemory.arrive` |
| Mac, Windows | `app/desktop/gpui/tests/parity.rs`, on the window as in `tests/window.rs` | `fake/demo.rs`, answering from `listing.json` |

The Mac and the Windows app have one player. It reports the system it runs on, as `mac` or `windows`, so neither can be
tried on the other's.

For each scenario a player:

1. Starts a new app over a new pretend server that holds `listing.json` and the jobs in `start.job`. The app finds
   `start.desk` saved, as after an earlier visit. With `start.password` a person has to sign in first.
2. For each act, makes the gestures in `do` one after the other. It uses what a person would use: the key, button, menu
   item, row or field itself, never a message or method behind it. After each gesture it lets everything settle.
3. Then looks at the screen once and adds an observation to `seen`, with at least the parts that `see` names. It reads
   them from what is drawn, not from the scenario. More parts do no harm.

A gesture whose control does not exist or is disabled ends the scenario: put its position in `missing` and leave the
acts from this one on out of `seen`. A crash or a timeout goes to `error`. Play the other scenarios all the same.

`FIND3R_PARITY_REPORT` names the file for the report and `FIND3R_PARITY_RUN` is repeated in it as `run`. Without the
first, as in the ordinary tests, a player plays and writes nothing.

```json
{
  "platform": "web",
  "run": "the value of FIND3R_PARITY_RUN",
  "result": [
    { "scenario": "renames in place", "seen": [{ "rename": "log.txt" }], "missing": null, "error": null }
  ]
}
```

## Gestures

| Gesture | Meaning |
|---|---|
| `Press` | A command. `by` names the way when it matters: `key`, `toolbar` or `context` menu. `on` names the row, job, remote or bucket it is for. `file` is what the file chooser answers; a name such as `pack/note.txt` means that the folder `pack` is chosen. `text` goes into the form that the command sends. With `attempt` it may be disabled: try it and go on either way, never `missing`. |
| `Choose` | Ticks an item in a menu or in the view options. With `quick` the next gesture follows at once: do not let anything settle in between. |
| `Click`, `DoubleClick` | On a row, by its name, in whichever column it is. |
| `ClickEmpty`, `ClickPlace` | On the space after the rows, on a step of the path bar or on a bucket. |
| `Key`, `Type` | For whatever has the keyboard. |
| `Fill`, `Submit` | Replaces the text of a field; sends the open form with its main button. `name` is also the field that renames a row. |
| `Agree` | Agrees to whatever this app asks before it begins the work. Does nothing when it asks nothing, so it is never missing. |
| `Answer` | Answers the question about a taken name, wherever this app asks it. |
| `Drag`, `DropFile` | Rows, or files from the computer, onto a `row`, a `column` named by its folder, a `bucket` or a `step`. The keys in `hold` are pressed after the mouse has gone down and moved; with `early` they are down before it goes down. |
| `Rest` | Nobody does anything for so long. Move the test clock. |
| `Arrive` | The open listing goes from `loading` to its next stage. |
| `Check` | With `answer` false nobody answers which of the selected rows are still there, until an `answer` of true, and what was asked before that stays unanswered. Everything else is answered. |
| `Lose`, `Regain` | The server or helper goes away; it would answer again, but nobody tells the app. |
| `Restart` | The app closes and opens again with what it saved. The server keeps its state. |

`hold` names a Mac's keys. A player for another system presses what does the same there: on Windows Control for `command`,
and Control for `option` in a drag, which copies.

A command about a job may need the job panel open. The player opens it when it is closed; only `job-panel` itself is
always one press.

## Observations

- Names are shown names, in reading order. A `pane` is a list of `{ "header" }` and `{ "row" }` lines. All rows of a
  scenario fit on a screen that is large enough, so make it large enough. Only the folder `paper/bulk/`, with more rows
  than a selection can name, does not; no scenario asks for its panes or its selection.
- `pane` begins at the open bucket. The desktop app's first column lists the buckets of the remote and the web has none. That
  difference is accepted, so leave that column out; `active` then counts from the bucket's column, too.
  Only a page with the buckets of a remote (`open-remote`) lists buckets as its rows.
- `selection` is what an action would touch now. The way down to an open column is highlighted but not selected.
- A selected row that is not listed, or not checked, is in no action's reach. Whether it is in `selection` meanwhile is
  left to the app, so no scenario asks for it.
- `note` is in the order of the `Note` table. Each app has its own words for them.
- `job[].action` is in the order of `JobAction`.
- `preview.kind` is what is really drawn: `none` for an icon with a reason. `preview.text` is the text on screen and
  null for everything else.
- `done` is what reached the server or helper since the last look, by meaning and not by call: a copy counts when it
  begins, not when it is planned. What one press does is one entry, also when it takes several requests or downloads. `item` is sorted by code unit, and a frozen selection is told by its keys. Paths are
  readable and start with the bucket; a folder ends in `/`. `target` is null where the table has no use for it.
  Reading (listings, previews, facts) does not count, except for `reload`, `reload-bucket` and `load-more`.

## Gaps

The Mac and the Windows app are one window, so they share one list of gaps (`DesktopGap`). A gap that only one of them had
would need a list of its own.

`FeatureGap` names what an app is expected to lack in `miss`:

- a command: its gesture, and no other, must be `missing`, and everything seen before must be right;
- a part of an observation: `instead` says what differs in it. The part must be seen, about the same object, with
  exactly this difference, and everything else must be right. A part that the player left out is a failure.

Anything else fails: a crash, a timeout, a scenario that was not played, a report from another run, a missing gesture
that is not declared, and a scenario that passes although a gap is declared. A feature without a scenario fails too.

## listing.json

- `listing[].target` is the target of `ListingOpen`. `stage` is what it shows over time: `ListingMore` leaves a `paused`
  stage, `Arrive` a `loading` one, and `ListingRefresh` a `complete` one that has a next.
- `row` holds the rows in the provider's order, which is also what a `loading` stage shows, without groups.
- `arrangement` has an entry for each field, order and group. `offset` lists positions in `row`, and `span` the groups.
  For a filter, leave out the rows whose name does not contain it (case does not matter), make the counts smaller and
  leave out empty groups. Nothing moves. `paper/bulk/` is recorded by name and without groups only.
- `object[].preview` is the answer to `PreviewDescribe`. `text` holds the bytes of a text. `pixel` is what the header of
  an image claims; the fake makes an image with such a header.
- `report` lists the names in the details of a job, by the job's label.

A folder that is not recorded is empty. No two buckets hold the same key.

## provider.json

The desktop app reads this file; the web app has the constants it is recorded from, in `shared/config/remote.config.ts`.

- `preset` is what the form fills in. `endpoint` has `{region}` where the region goes, and is empty when only the user
  knows the address. `ask` names what is asked for; the rest stays under Advanced.
- `text` and `advice` hold the words. In `advice`, `{provider}` is `called` and `{host}` the address.
- `vector` holds the fields as they were typed (`from`) and those that have to change (`to`). `saved` is the address
  the remote has already.

## section.json

Vectors for the function that places rows and headers, for a TypeScript and a Rust test. Offsets count rows only.

- `lane` is how many cells fit in a line: 1 for a list and a column, any number for icons. It is null for the gallery.
- `line` is the number of lines, `header` where each header goes, and `cell` where the row at an `offset` goes.
  A header has a line to itself, and the first row after it begins a new line.
- The gallery's strip is a single line. `column` equals the offset, and a header marks the first item of its group
  without taking a place.
- `visible` says which rows the lines `first` to `last` show: offsets from `start` up to, but not including, `end`.
- Vectors of 250,000 rows name only some cells. The function must not walk over all rows to answer.
