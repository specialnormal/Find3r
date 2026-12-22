# Rules of the Mac window

**Helper.** One process, many calls. A reader thread routes each frame by request id; a writer thread owns stdin. Every
chunk is acknowledged when the window consumes it, so a slow window slows the helper. Dropping a stream sends
`Interrupt`. A line on stdout that is not a frame, or a dead process, fails every open call with `Failure::Dead`; the
window then offers Restart and never retries a change by itself. The helper's stderr goes to ours, never to the UI.
A call without a payload sends `null`; the server refuses `{}`.

Helpers are started one at a time (`SPAWN` in `service.rs`). macOS opens a pipe and closes it to other children in two
steps, so a helper started in between would hold the first one's output open, and its death would go unnoticed.

**Listing.** Rows arrive in pages of 200 and at most 40 pages are kept, so 100,000 rows cost the same as 1,000. A page
of an older revision is dropped. Rows of the previous revision may stay on screen until replaced, but nothing acts on
them: `Listing::current` decides.

**Selection.** Marks are keys, never offsets. Up to 1,000 picked rows are sent as keys; a larger range or Select All is
frozen by the helper into a manifest. A new sort order drops a manifest and says so.

What is highlighted is exactly what a delete or move takes. Four rules keep it so:
- `Finder::renew` is the only way an open listing gets a new revision. It drops a manifest and has the helper find each
  picked key again. A key it cannot find, because of a refresh or a filter, is let go; above 200 keys all are.
- An answer counts only for the listing and revision it names, and only if the user has not pointed elsewhere since
  (`aim`). Revisions count from one in every listing, so a number alone proves nothing. A late manifest is released.
- `Finder::ready` stands before every action on the selection. It refuses while a manifest or a proof is on its way, and
  it voids pending searches, so the highlight cannot move under an open question.
- A manifest is known here by position, so it never highlights a row of an earlier order.
- Select All names the rows listed here. The helper may have read more pages meanwhile, which changes no revision. The
  reply, not the request, says which rows are highlighted.

**Change.** Every change is planned first. The plan starts by itself unless it moves or deletes, has a conflict or a
notice, or renames several items; those wait for the user.

A conflict's tick and answer belong to one question of one job (`Board`). The same item asked about again, because the
target changed meanwhile, is a new question: unticked, and shown even if the panel was closed. Only the question's id
tells them apart, since the new file may have the same size and time.

**Secret.** Save empties the form's secret fields as soon as the request is sent, whatever the answer. Test keeps them
in the open form so the user can save next; closing the form drops them.

**Untrusted name and content.** Only the types in `look::safe_to_open` open in another app, because a preview copy has
no quarantine flag. Everything else must be downloaded.

**Name.** Truncated in the middle on grapheme clusters, measured with the real font, so Thai vowels and tone marks stay
with their consonant and the extension stays visible.

**Color.** The sidebar is translucent but at least 85% opaque, so its text stays readable over any desktop picture.

**Keyboard.** A field that closes takes the focus along, so the window gives it back to the list on the next draw.
Without that, every key and menu command goes nowhere.

**Driving.** `src/drive.rs` plays a script in the real window and photographs it, for `deploy/drive.sh`. Sending keys or
taking pictures from outside needs permissions only the user can grant. The `drive` feature is never in a release.

**Unsafe code** is confined to `mac.rs`.
