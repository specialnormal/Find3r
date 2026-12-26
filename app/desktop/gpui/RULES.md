# Rules of the desktop window

**Helper.** One process, many calls. A reader thread routes each frame by request id; a writer thread owns stdin. Every
chunk is acknowledged when the window consumes it, so a slow window slows the helper. Dropping a stream sends
`Interrupt`. A line on stdout that is not a frame, or a dead process, fails every open call with `Failure::Dead`; the
window then offers Restart and never retries a change by itself. The helper's stderr goes to ours, never to the UI.
A call without a payload sends `null`; the server refuses `{}`.

**The Mac helper sits beside the window in `Contents/MacOS`.** macOS recognizes it there as signed code inside the
bundle. `tests/service.rs` checks where the window looks and the package check starts the helper from that folder.

**A helper that cannot start.** Its output closes a moment before its code can be read, so `service.rs` waits up to a second
for the code before it reports the death. `Why` turns it into words and one button: Try Again where the user can change
something, the download page where only a newer Find3r helps, Restart for the rest. A helper file that is not there means
an app that was not unpacked whole, which on Windows happens to everybody who opens a zip and starts the program in it.

**Settings.** One sheet, which is also what About opens, so the version is in one place. Problems with a check, the reports or the cache
stand beside the button that was pressed, not in the message bar behind the sheet.

Helpers are started one at a time (`SPAWN` in `service.rs`). macOS opens a pipe and closes it to other children in two
steps, so a helper started in between would hold the first one's output open, and its death would go unnoticed.

**The notice about reports** counts as seen when a frame was drawn with the sidebar open and nothing over it (`tell_shown` in `setting.rs`), once
for each helper. The helper keeps the time, so telling it again does no harm.

**A panic** is told to the helper started last, by file, line and column (`fault.rs`). Its message goes to stderr as ever and
nowhere else, because it can name a file. The thread that panics may hold any lock, so `farewell` in `service.rs` waits for
none, and the reader lets go whoever waits there before it touches the table of requests. The hook holds the helper weakly:
a strong handle would keep its stdin open after the window is gone. A viewer has no hook, since what it chokes on is the
user's file. Enforced by `tests/panic.rs`.

**Host.** One window for macOS and Windows. What differs is asked of `Host` (`host.rs`), and the finder asks the one in
`Outside`, so `tests/host.rs` plays both systems on either machine. Only what is fixed when the program is built takes
`Host::OWN`: texts, fonts, colors. A key is written `secondary-…`, which GPUI turns into Command or Control. A key that
belongs to one system stands in that system's part of `action::bind`, and a menu shows the later of two keys.

**Bar on Windows.** The toolbar is the title bar, so there is one row of 52 px on both systems. GPUI Component's own
title bar is a second row of 34 px. The system is told which place is what (`WindowControlArea`), and then moves,
maximizes and closes by itself, with its choice of layouts over the middle button. That has these consequences:
- GPUI answers with the first named place whose hitbox the pointer reaches (`gpui-0.2.2/src/window.rs`), and the bar lies
  under everything in it. So each control in the bar must `occlude()` it. One that only stops the event looks right in a
  test and moves the window in fact. `only_the_empty_bar_moves_the_window` presses each of them.
- No control may stop a press on minimize, maximize or close: GPUI then forgets it, and nothing happens on release.
- These three lie on the window itself and not in the bar, so a question that dims the window leaves them in reach, as
  the traffic lights are.
- The bar begins 4 px below the edge unless the window is maximized. Otherwise the upper edge could not be dragged.
- The smallest window is 960 px wide there, 100 more than on a Mac, because the three buttons need the room.

GPUI only stores the menu bar on Windows. The menu button opens the same list (`action::menu`). It leaves out Services
and Cut, which act on what the system or a text field holds.

The window is opaque on Windows. Its blur lags behind a window that is dragged.

**Pane.** Each folder on screen is a `Pane` with its own listing. List and icon view have one, the column view has one
for every level from the remote down. The window has one selection, clipboard and set of late-answer guards, and they
belong to the active pane. Entering another pane lets go of the selection and its manifest. New Folder, Paste and Upload
use the active pane's folder; dropped files go to the column under the pointer. A late answer finds its pane by listing
id, or by the pane's serial while it has none, and is dropped when no pane has it.

At most eight folders are open (`column::LIVE`), and every open one is watched: the helper neither loads nor refreshes a
listing nobody watches. The farthest from the active pane closes first, also when the helper has no more room for the
active one. A closed pane keeps its place and scroll position and opens again when the keyboard comes near. The remote's
buckets are held whole and count for nothing.

Selecting a folder adds its column at once, so nothing jumps, but asks for it only after 150 ms of rest. A click, the
right arrow or Command-Down asks at once. A filter belongs to the active column and ends when the keyboard leaves it. A
sort applies to all.

**Listing.** Rows arrive in pages of 200 and at most 40 pages are kept in the whole window, so 100,000 rows cost the
same as 1,000. The active pane gets what the others leave; those keep at least two, and none drops a page of the range
last asked for. A listing waits for at most six pages: a fling interrupts the requests it passed. A page of an older
revision is dropped. Rows of the previous revision may stay on screen until replaced, but nothing acts on them:
`Listing::current` decides.

**Layout.** `state/layout.rs` alone turns a row into a place and back, for the list and the icon grid, with or without
groups. Both are drawn by one `uniform_list` whose unit is as high as a group's header; a taller line hangs from the
first of its units in sight. Measured at 250,000 rows, `list` first shows a scroll bar that is 98% wrong, or measures
everything for 10 s, and `v_virtual_list` allocates up to 13 times as much for each frame. GPUI keeps positions as
`f32`, so past about 6 million points a row can be half a point off.

`uniform_list` measures its first item on every draw. That call must not fetch rows, or the end of a long folder would
fetch the start again and again.

**Group.** The helper sorts and groups; the window only draws the spans it is told. They come with every watch message
and are never kept by revision alone, because midnight moves files between Today and Yesterday without a new revision.
Headers are no rows: arrows, ranges, type-ahead and Select All pass over them because they work on row numbers, and only
`Layout` knows where a header stands. While rows are still loading they come unsorted, so no header is drawn and the
status says that groups appear later.

**Look and desk.** One `DeskLook` holds for all folders. The start asks for the desk before it chooses a remote, and
saves nothing until the answer is there; without a readable one the window opens as if for the first time. A change is
saved after it rested for 400 ms. Quitting sends the last one and waits at most 300 ms for the answer, by polling, since
GPUI may not block there. A helper that was restarted changes nothing on screen.

**Gallery.** It selects nothing by itself, so opening it reads nothing. After 250 ms of rest it asks for one
description, and for the bytes only if the server calls the file `automatic`. Moving on drops the task, which interrupts
the call. The strip is drawn from names alone. It has its own arithmetic (`state/strip.rs`), because GPUI's list runs
downwards only.

Quick Look and the gallery each hold one decoded image. `Finder::put` and `Finder::put_look` are the only ways these
change, and they also free the texture (`picture::release`); dropping the `Arc` alone would leave it in GPUI's atlas.
Never give GPUI the path of an image: its loader decodes every frame of an animation and keeps the result for good.
`picture::read` asks the header first, refuses more than 50 million pixels, decodes the first frame alone and keeps at
most 2,560 points a side. Decoding takes four bytes a pixel for a moment, so 200 MB at worst. A file that is not read says why and offers what works: Quick
Look, Open in App or a download.

**Moving pictures.** Quick Look plays an animated GIF; the gallery shows its first picture, because nobody asked it to
move. `motion::play` decodes one picture at a time and reads the file again for each turn. GPUI's own animation needs
every picture in memory, and a budget for that would leave ordinary GIFs still. It ends at the first damaged picture,
since beginning again would spin. A canvas above 4 million pixels stays still. The decoder has a memory limit of its own:
a small canvas can still claim a huge part. The thread ends when `look_task` goes, which holds its receiver.

**Document.** Quick Look shows a PDF with PDFKit or `Windows.Data.Pdf`, so nothing is bundled. Both are large readers of
untrusted bytes, so they run in a second process (`viewer.rs`): this same program started with `--viewer <path>`, before
GPUI starts. One that crashes, hangs for 10 s or lies about a size is ended, and the window says that the page cannot be
shown. This contains accidents. It is no sandbox, since the process keeps the user's rights. It ends when its input does,
so also when the window crashes. The window asks for one picture at a time and only for what is near the view then;
nothing is sent unasked. `Offer::of` decides from the description, before anything is fetched: above 64 MB the file is
left to its app, because it is copied whole first. The gallery fetches no document and points to Quick Look. Moving on
with Quick Look open rests for 250 ms before it fetches one. `Reader` holds only pages near the view, and their textures
go with it. A document longer than 500 pages is cut and says so. A test must not move its clock while a viewer works
(`Stage::pass`), or the 10 s pass at once.

`Outside::viewer` names the program, since in a test the running program is the test. None means that this system reads
nothing by itself.

**Sound and video.** The same second process plays them, with AVPlayer or the media engine of Windows. The window asks 30
times a second where it is, and gets the newest picture with the answer; what nobody asked for is never made, so a slow
window loses pictures and no time. Whatever a person asks for goes through that same loop, and of each kind only the last
wish counts: two loops would mix up their answers, and a dragged knob would queue. When nothing plays, the questions end after a moment. A file never starts by itself.
Pictures are at most 1,280 points a side. On a Mac the file may refer to no other file or address; Windows is given bytes
and no address. On both a file that lies elsewhere must not be fetched through a preview.
Only `video/mp4`, `audio/mp4` and `audio/mpeg` are offered, because both systems play them without an addition. AVPlayer
works through the run loop of its thread, so the viewer turns it between two questions (`native::listen`). The functions of
Media Foundation are looked up while running: Windows N lacks the library, and an app that imports it would not start
there. Windows opens a sound only where there is something to play it with, which a build machine lacks, so its tests
accept that answer.

**Preview bound.** Quick Look asks for `look`, the gallery for `gallery`, Open in App for `none`. A bounded text may end
inside a character, and that end is dropped. Never open a bounded copy in an app. A bounded fetch names the version that
was described. If the object changed in between, `Client::show` describes it once more, so that a file that grew is
refused as large; the second time the window says that it changed.

**Search.** The field narrows the loaded rows, or asks the provider for keys that begin with its text. Results of the
latter lie in many folders, so the column view shows them as a list, and dragging one asks where it came from.

**Upload.** The dialog of macOS takes files and folders at once. The one of Windows offers nothing but folders as soon as
it may choose any (`FOS_PICKFOLDERS`), so there Upload Files and Upload Folder are two commands, and Upload never asks
for folders. `Outside.host` decides that and not GPUI's `can_select_mixed_files_and_dirs`, which says yes in every test.

**Drag.** A row drag carries nothing but a mark (`Load`); the finder knows the rows. `state/carry.rs` decides between
move, copy and refusal, for the label under the pointer and for the drop alike, so the two cannot disagree. The window
clears the target first on every move, and a place under the pointer then sets it: parents hear a move before their
children. Rows drawn outside the part in sight do not count. A drop is planned like any other change.

The key that makes a drag copy is Option on a Mac and Control on Windows, as in their file managers (`Host::copies`).
Control also adds a row to the selection there.

**Command.** One macro in `action.rs` makes the actions and gives each its `Feature`; a new command without one does not
compile. What people do without a command stands in `GESTURE`, what this app lacks in `GAP`. The three menus (toolbar,
context, menu bar) are built from the same entries.

**Panel.** With too little room for the rows beside Info and Jobs, the two stand one above the other.

**Selection.** Marks are keys, never offsets. Up to 1,000 picked rows are sent as keys; a larger range or Select All is
frozen by the helper into a manifest. A new sort order drops a manifest and says so.

An action takes exactly what is highlighted when it is chosen, and a confirmation names what it holds: the plan's count
and size, and the first names the plan holds (`JobPlan.root`), never names from the screen. An open
question keeps its plan, even if the highlight changes or ends meanwhile. These rules keep it so:
- `Finder::renew` is the only way an open listing gets a new revision. It drops a manifest and has the helper check all
  picked keys again, in one call (`proof.rs`).
- A key is let go of only when a listing that had finished does not have it, because of a refresh or a filter. While the
  listing loads, a row that is not there may only be not there yet, so the check goes on with every page. If the listing
  stops half way, the window says that it is unsure.
- A failure or a missing answer says nothing about any key. A check may take 4 seconds and is tried three times. Then
  the window says so, with a button to try again, and the next news of the listing starts another try.
- Select All and a range wait for their manifest in the same way. Choosing anything else ends the wait. A sort or a filter that is not answered stops no
  action, since rows are named by key.
- A check belongs to one selection in one order of the rows. Another one drops it, and its answer with it.
- At most one check, one freeze and one search for a row are open. The next one, or a choice that needs none, drops the
  task, which interrupts the call. A manifest that crosses with the interrupt is released (`Service::call_or_undo`).
- An answer counts only for the listing and revision it names, and only if the user has not pointed elsewhere since
  (`aim`). Revisions count from one in every listing, so a number alone proves nothing. A late manifest is released.
- `Finder::ready` stands before every action on the selection. It refuses while a manifest or a proof is on its way, and
  it voids pending searches, so the highlight cannot move under an open question.
- A manifest is known here by position, so it never highlights a row of an earlier order.
- Select All names the rows listed here. The helper may have read more pages meanwhile, which changes no revision. The
  reply, not the request, says which rows are highlighted.

**Press.** Rows arrive and go while a button is held. So an element's id names what it stands for (key, place, remote,
job or question), never its position: GPUI gives a click to whatever has the id that was pressed. A handler gets a
`Spot`, a place and a key, and looks up where that is now. The window remembers the pressed spot too, because GPUI only
knows the element: a press on a row that moved away would otherwise be a click on the empty part around it. A second
click opens only what the first one was on. A drop counts only over the place that was last named, and for rows that are
still selected. Files go to the folder that was open when the panel was asked for.

**Change.** Every change is planned first. The plan starts by itself unless it moves or deletes, has a conflict or a
notice, or renames several items; those wait for the user.

A conflict's tick and answer belong to one question of one job (`Board`). The same item asked about again, because the
target changed meanwhile, is a new question: unticked, and shown even if the panel was closed. Only the question's id
tells them apart, since the new file may have the same size and time.

**Remote form.** One button asks the provider and saves what it accepts. The secret stays in its field until then, so a
refusal does not cost it; saving or closing the form drops the fields with their undo history, and closing also takes
back a question that is still open. "Save Anyway" shows only when the provider was the problem. What a provider asks for,
and every word about it, is `app/parity/provider.json`, which `state/preset.rs` reads; `Draft::tidy` and the web's
`TidyForm` pass the same vectors.

**Untrusted name and content.** An image is refused by its header, also in Quick Look. Only the types in
`look::safe_to_open` open in another app, because a preview copy has no quarantine flag on a Mac, and on Windows its mark
is only a second barrier. It lists what may be opened, never what may not: nobody can name everything that Windows runs.
Everything else must be downloaded. The path is given to Windows with backslashes, which is all it opens files by.

**Name.** Truncated in the middle on grapheme clusters, measured with the real font, so Thai vowels and tone marks stay
with their consonant and the extension stays visible.

**Color.** On a Mac the sidebar is translucent but at least 85% opaque, so its text stays readable over any desktop
picture. On Windows it is opaque.

**Rename.** Leaving the field gives the new name, as in Finder and on the web; only Escape does not. The object is noted
when the field opens, because another folder may be shown by the time the name is given.

**Keyboard.** With nothing selected, Down and Right enter at the first row, Up and Left at the last, whatever row the
keyboard was on. Beside a list there is nothing, so Left and Right do nothing there; in a column Left leads to the
parent.

Return renames on Windows too, as in both other apps, although Explorer opens. F2, Delete, F5, Alt with the arrows and
Ctrl+Shift+U come on top there. Delete is bound for the list only, or it would delete a file while someone corrects a
name. GPUI takes AltGr for no modifier at all, so Ctrl+Alt+S does not take a letter from a Polish keyboard.

A field that closes takes the focus along, so the window gives it back to the list on the next draw.
Without that, every key and menu command goes nowhere.

**Parity.** `tests/parity.rs` plays `app/parity/scenario.json` with keys, clicks, menus and drags, and writes what can
be seen. It never judges and never reads the expectation; `cmd/parity-check.bun.ts` does that. Its helper
(`fake/world.rs`) answers from the recorded `listing.json`. The bucket list is no pane of the contract and is left out.
GPUI never forgets where something was drawn once, so `Stage::seen` draws everything again in another place and believes
only what moved with it. A row counts as selected only where its highlight is drawn (`Finder::highlight`, the one
function for all views), and a sort or a group only where its tick is, in a menu that the player opens for that. While a
field or a question has the keyboard, no menu can be opened and the report leaves both out. The player reports the system
it was built for and uses that system's own keys: Control for Command, Control for Option in a drag, F2, F5 and Delete.
An upload counts only if the dialog that was asked for lets a file be chosen, and the same for a folder.

**Driving.** `src/drive.rs` plays a script in the real window and photographs it, for `deploy/drive.sh`. Its commands
can also set the window's size and its light or dark look, run a command by name, and press, drag or open a context
menu. The pointer goes through AppKit. An event made by hand always carries button 0, so a context menu is asked for
with Control. A press before the first draw of a folder hits nothing: rest first. Sending keys or taking pictures from
outside needs permissions only the user can grant. The `drive` feature is never in a release.

**Native.** `src/native/` holds what GPUI lacks, one file for each system with the same names. Unsafe code is confined to
it. On Windows nothing is needed to move a window, and no script can drive one yet: the runner photographs it from outside.
There the helper is `find3r-service.exe` beside the window's program, and starts without a console of its own.

**Program file.** `build.rs` gives the Windows program its icon, as number 1, which GPUI loads, and the version of
`package.json`. It has no manifest: GPUI links its own, and two would not link. Only a Windows machine compiles
resources; elsewhere the program is type-checked and never linked. `deploy/icon.ico` is cut from `deploy/icon.png` by
`bun run icon`, on a Mac, without the margin and the shadow that only macOS wants.
