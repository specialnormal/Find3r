# Views, groups and parity (v0.2.0)

Settled by Claude Opus, GPT Astra and Gemini Neon in two rounds. It amends spec.md, whose other rules still hold.

## Arrangement and groups (server)
- `Arrangement.group: GroupField` = none, name, kind, modified, size. Decoding default none. Sort fields stay name, kind,
  modified, size with a direction. "None" is a group choice, never a sort. Storage class and "folders first" are out.
- `server/usecase/group.usecase.ts` groups at the end of `arranged`, after filter and sort, by a stable partition that
  yields like `sweep`. No S3 request.
- `Listing.group`: ordered `{ label, count }`, never an empty group, at most `ListingLimit.GROUP` (100). Counts add up to
  `rowCount`. Same message as revision and order. Empty when `group` is none or rows are not sorted.
- Offsets count rows only. Headers are layout: not selectable, focusable or draggable. Windows, locate, freeze and
  manifests do not change. A Shift range across a header is exactly the rows between.
- Folders are always the first group, "Folders".
- Name: 0-9, A to Z, each Thai consonant, Other; from the first character of `NaturalKey` before digits are encoded
  (accents folded, Thai leading vowels already behind their consonant).
- Kind: Images, Movies, Audio, PDF Documents, Documents, Code and Data, Archives, Other. The server's media table is the
  only authority; no extension means Documents; add mkv, avi and whatever else the two clients' icon tables know.
- Size, on raw bytes, lower bound inclusive, decimal: 1 GB or more; 100 MB to 1 GB; 10 to 100 MB; 1 to 10 MB;
  100 KB to 1 MB; under 100 KB; Zero bytes.
- Date, calendar days in the server's zone, D = today, first match wins: Future (after D), Today, Yesterday, Previous 7 Days
  [D-7, D-2], Previous 30 Days [D-30, D-8], months of this year, 20 earlier years, Earlier.
- When group and sort use the same field, the listed order above belongs to that field's default direction (name and kind
  ascending, size and date descending); the other direction reverses the groups, Folders stay first.
  When they differ, groups keep the listed order and the sort works inside each.
- Midnight: a watched view grouped by date is grouped again at the next local midnight, and when watched again after one.
  If only labels change and no row moves, new spans go out under the SAME revision; a revision means that offsets may have
  changed, and a needless one drops selections. Clients must not cache spans by revision alone.
- One predicate decides "sorted" for `settle`, `open` and `arrange`: sorted when complete, paused, full or crowded; provider
  order while loading. Today a listing that has just paused is not sorted. Resuming clears the groups in a new revision first.
- Clients say "Groups appear when loading pauses or ends" while a group is chosen and rows are unsorted; partial listings
  are labelled as today.

## Panes
- One pane per folder. One selection, clipboard intent and set of late-answer guards for the window, owned by the active
  pane. Entering another pane clears the selection and releases its manifest. New Folder, Paste and Upload use the active
  pane's folder, a drop uses the column under it. Every late answer finds its pane by listing id and is dropped otherwise.
- At most 8 live panes, both apps. EVERY live pane is watched: an unwatched one stops loading, is never sorted and never
  hears of changes. Deeper trails keep place, trail key and scroll position and reopen when entered. When the active
  listing is `crowded`, the live pane farthest from it is closed first.
- Mac: 40 pages of 200 rows for the whole window, active pane first, others at least 2, and never a page of the last range
  asked for. Pending requests are bounded too.
- A child opens after 150 ms of rest while arrowing, at once on click, Right or Command-Down.
- Columns end with the details of the selected file. Try Again reloads the column that failed.

## Gallery
- Large preview above a virtual strip of type icons. The strip fetches no object bytes and keeps group order.
- After 250 ms of rest: one description (a HEAD), whose new `automatic` flag is true only for inline images up to 8 MiB and
  text; then one read, of at most 64 KiB for text. The server enforces both, on RPC and on HTTP, before it reads.
  Moving on interrupts it. Otherwise: large icon, facts, the reason, Quick Look or Download.
- A bounded copy is asked for by an explicit field and has its own slot. Open in App must never get a cut file.
- One decoded image alive. The Mac checks pixel dimensions before decoding and releases the image after. The web cannot
  check before decoding: a declared difference. Quick Look keeps its limits and stops fetching more text than it shows.

## Look
- One look for all folders and columns: view, sort, direction, group, icon size (S, M, L), item info under icons, details
  column. Filters and selections are never kept.
- Web: look in localStorage, place in sessionStorage under `find3r.desk`; an old value there must still give its place.
  Mac: `DeskRecall` and `DeskSave` in `NativeRpc`, `DATA_DIR/desk.json`, place included; recalled before the default remote
  is chosen. Unreadable values give defaults and never stop a start.
- View Options (Command-J) shows these, each only where it has an effect.
- Toolbar: view menu (Icons, List, Columns, Gallery with a tick), group menu, sort menu. Empty space menu: New Folder,
  Get Info, Group By, Sort By, Show View Options. Command-1 to 4 and the Option alternatives.

## Parity
- `shared/config/feature.config.ts`: `Feature`, `Platform`, `FeatureGap` with a reason. `app/parity/scenario.json`: for each
  feature a start folder, gestures and one shared expectation (names, headers, panes, selection, payloads).
- Both real interfaces play every scenario: Vitest on the assembled web app, `tests/parity.rs` on the GPUI window. Orders
  and spans in the scenarios are recorded from the real `ListingUsecase`, not from either app's fake.
- A declared gap must fail its scenario by the expected missing capability. A timeout, a crash, a skipped scenario or an
  unexpected pass fails the check. A feature without a scenario fails.
- Every command maps to a feature: `satisfies Record<Action, Feature>` in TypeScript; in Rust one macro makes both the
  actions and their exhaustive map, because `actions!` makes separate types.
- Closed in this version. Mac: columns, prefix search, remembered place and look, toolbar Delete and sidebar toggle,
  dragging rows to folders, columns, buckets and path steps, job details. Web: info that follows the selection, size under
  icons. Both: leaving a rename field commits.
- Declared gaps. Web: folder download, folder upload, downloading a frozen selection, Open in App, bucket list as a page,
  reloading that list, window and quit, checking an image's dimensions first. Mac: PDF, audio and video inside Quick Look (the kit cannot draw them),
  choosing a file again after an interrupted upload (it reads the file by itself), sign-in.

## Rejected
Client grouping (clients hold windows); headers as rows or offsets (breaks freezing and counts); per-folder settings;
strip thumbnails (one read for each file); watching only the active pane and its child (see Panes); a parity checklist, or
each suite recording its own claims.
