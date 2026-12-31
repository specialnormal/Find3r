# Rules

Why Find3r is shaped as it is. The [specification](plan/spec/finder/spec.md) holds the full requirements, and the
[project-rules skill](.agents/skills/project-rules/SKILL.md) says how to maintain this file.

## One contract

[`finder.dto.ts`](shared/dto/finder.dto.ts) is the only definition of a call. The web app reaches it over WebSocket
and the Mac app over stdio, so a rule fixed once holds in both. Usecases type their methods with
[`Call`](server/entity/call.entity.ts), which makes a contract change fail to compile where the work is done, and
leaves controllers nothing to do but forward. `NativeRpc` is a separate group because a browser must never name a
path on the server. File bytes never travel in RPC: one large object would stall every other call on the socket.

The Rust client replays [`app/desktop/frame`](app/desktop/frame). [`frame.test.ts`](cmd/frame.test.ts) fails when the
contract drifts from those files. Facts measured on Effect 4.2.1 that a client must honour:

- A call without a payload sends `"payload":null`. `{}` or a missing field is a defect.
- A chunk is acknowledged once, however many values it holds. The next one waits for the ack.
- `{"_tag":"Interrupt","requestId":"1"}` is answered by a Failure exit whose cause is `Interrupt`.
- A bad payload or unknown call is a `Die` in that call's exit. A line that is not JSON is a `Defect` without an id.
- `layerProtocolStdio` interrupts the fiber that built it when stdin ends. Launch it, never build it inline.

See [Transport](plan/spec/finder/spec.md#transport).

## Object identity

An [`ObjectKey`](shared/dto/key.dto.ts) is the key's bytes in one canonical percent-encoding. S3 keys may hold bytes
that are not UTF-8, and providers spell the same key differently, so a display name can never address an object.
Keys with a `.` or `..` segment are listed but refused by every operation, because HTTP clients rewrite them into
other keys. An ETag identifies a version within one remote only and is not a checksum.

A listing validates keys with the same single predicate as the `ObjectKey` schema, without constructing each branded
value through Schema (`ParseObjectKey`, `CanonicalObjectKey`, `EncodedObjectKey`). Plain ASCII keys skip decoding and
re-encoding; unusual spellings still take the byte path, so equality and the 1,024-byte limit stay one rule.

A version is ETag, size and time together, compared by [`IsVersion`](server/entity/object.entity.ts) and nothing else.
The ETag of a small object covers its bytes only, so the same bytes written again with other metadata keep it. Times
count by the second, because HEAD has no milliseconds and a listing does.

Cloudflare R2 takes all Unicode spellings of a name for
[one object](https://developers.cloudflare.com/r2/reference/unicode-interoperability/) and lists the spelling written
last. Everywhere else a key is its bytes. [`KeyIdentity`](server/entity/connection.entity.ts) is therefore the only way
to ask whether two keys are one object: it folds to NFC on R2 and nowhere else. Its result is for comparing and is
never sent. Without it, a rename to the other spelling copied an object onto itself and then deleted it.

- A server is R2 when its remote is set to R2 or its host ends in `.r2.cloudflarestorage.com`. The host catches a
  remote saved as "custom", and the setting catches R2 behind a proxy.
- R2 that shows neither sign is held by a last guard: no source is deleted when its copy has an equal version under a
  key that differs only in spelling. Two spellings on a server that keeps them apart meet this guard too when both were
  written in the same second. The move then keeps the source, which is the safe mistake.
- Locks, refreshes of listings and free names for Keep Both fold everywhere. Folding too much costs a short wait there.
- Two spellings that would meet on R2 stop the job before it starts, as two items with one destination. A conflict
  answer could only choose which of them to lose.
- Cloudflare does not say how a prefix is matched or where a folded name stands in a listing. A search in a listing
  therefore never ends its prefix inside a name on R2. The memory server folds prefixes, which is an assumption.
See [S3 adapter](plan/spec/finder/spec.md#s3-adapter).

## Writes state what they expect

Every write and delete in [`ObjectRepository`](server/repository/object.repository.ts) carries an `Expectation` or a
version. There is no way to say "whatever is there", so a silent overwrite cannot be written by accident. The
repository checks with HEAD, then lets the provider enforce the condition. A provider that rejects the header is
remembered and served without it; a failed condition is a change and is never retried without the header. Some
providers accept a header and ignore it, so only a refused false condition counts as proof.
Support is tracked per request, since a provider may enforce a header on one and ignore it on another, and a header
counts as refused only when the same request then works without it. Garage 2.6 ignores every guard except
`x-amz-copy-source-if-match`.
The look before a request may fail like the request itself. A caller that must know whether anything was sent passes an
`Attempt`, which wraps the changing request alone.
[`object.suite.repository.ts`](server/repository/object.suite.repository.ts) holds every implementation to this.

## Talking to S3

[`s3.adapter.ts`](server/adapter/s3.adapter.ts) decides what a lost answer means. A write that may have left the
machine fails as `timeout`, never as `unreachable`, so that callers check before trying again. Only reads are repeated
freely; a part is repeated only after a clear refusal. Garage answers 503 under load, which callers must expect.

- Control XML is read by an iterative scanner. It refuses `DOCTYPE` and every `<!` declaration other than comments
  and CDATA, normalizes line endings, and turns any malformed document into `XmlFault`. `listObject` uses the
  one-pass listing reader: a fast path for S3's compact listing, with the general scanner for comments, CDATA,
  attributes and prefixes. Both share the same field decoder and error order.
- Errors carry the provider's code and never its message, which may quote a key id or the signed request. Effect's own
  HTTP span is off, because it would record the session token.
- One bounded retry policy owns every provider attempt ([`retry.config.ts`](shared/config/retry.config.ts)). The S3
  transport repeats a read or HEAD at most once after a transient failure, with one 30-second deadline per attempt and
  one 45-second budget shared by all attempts; a part or an abort repeats at most once and only after a clear refusal;
  a write that is never repeated by the protocol (`put`, `copy`, `delete`, upload create and complete) is sent once.
  Region redirect stays one extra signed request inside one attempt, never another retry. Usecases no longer wrap
  repository reads or parts in their own `Steady` retry: `ObjectRepository` and the in-memory repository apply this
  same attempt limit at their boundary. A write reconciled by the caller (job transfer/delete/upload finish and folder
  creation) sends at most two total attempts within one write deadline, checks before resending after a doubtful
  outcome, and records an Intent before every sent request. Probe cleanup uses at most one retry of its own. The budget
  is why a dropped HEAD costs at most 45 seconds instead of 16 nested attempts at 30 seconds each, while an immediate
  503 still gets one retry.
- Garage says `AccessDenied` for a wrong secret too. [`fault.adapter.ts`](server/adapter/fault.adapter.ts) reads its
  message to tell the two apart, and HEAD has no message, so a HEAD alone still reports a denial.
- Whitespace in a header is folded in the signature only. Folding what is sent would change stored metadata.
- We send metadata beyond ASCII as raw UTF-8. R2 and Amazon answer it as RFC 2047 words, and Amazon also takes our
  bytes for Latin-1 first. `MetadataText` in [`sigv4.adapter.ts`](server/adapter/sigv4.adapter.ts) decodes the words
  and then undoes Latin-1, or a move would find other metadata on the copy and keep its source. Both steps leave alone
  whatever is not complete and valid. The second is ambiguous: text that really is `Ã©` reads as `é`. R2 is known to
  keep the text, so the step is left out for encoded words there. Only `x-amz-meta-*` is decoded, because no provider
  documents more.
- Only Amazon and R2 are read that way, told by their official host and otherwise by the setting (`WordFormOf` in
  [`connection.entity.ts`](server/entity/connection.entity.ts)). Everywhere else a value that looks like an encoded
  word is just that text. R2 and Amazon decode such a value on write, so a move of one to them keeps the source.
- Whether bytes are UTF-8 is decided by a decoder that fails, never by looking for U+FFFD, which is a legal character.
- A HEAD refused for its region has no body to name the right one, so the client asks for the bucket's location.
- [`s3.bun.adapter.ts`](server/adapter/s3.bun.adapter.ts) turns off redirects and decompression. Its tests are live.

**Each HTTP client is a layer of its own.** Effect builds a layer once for each app, so two clients made from
`FetchHttpClient.layer` are one client with the options of whichever came first. The look for updates once took the place
of the S3 client this way: gzip objects were inflated on their way and every download of them broke. `Layer.fresh` in
[`s3.bun.adapter.ts`](server/adapter/s3.bun.adapter.ts) and [`link.bun.adapter.ts`](server/adapter/link.bun.adapter.ts) keeps them apart, and
[`adapter.bun.test.ts`](cmd/adapter.bun.test.ts) makes both in either order.

## Jobs

A job freezes its manifest before the user confirms, and `JobStart` repeats the count so that the confirmed job is the
one that runs. A move deletes nothing until every copy is verified and the phase change is on disk, because a crash
between the two must leave the source. The [journal](server/entity/job.entity.ts) records intent right before the
changing request is sent, so an unknown outcome can be checked instead of guessed. Jobs live in the application's scope and
outlast their client. After a restart they wait for the user.

A folder's manifest holds only keys that lie in it. A provider that lists anything else is refused, because deleting or
moving on its word would destroy what the user never chose.

A frozen selection nobody uses for `JobLimit.PLAN_MILLIS` is let go
([`manifest.usecase.ts`](server/usecase/manifest.usecase.ts)). One whose caller left before the answer is released at
once, because nobody else knows its name. One whose answer was lost with the connection cannot be told from one that a
reconnecting window still holds, so it waits for that time.

A plan, a run and a resume each look up a remote once and use that connection throughout. The plan records the address
of the very connection it read with, and a run is refused when its own leads elsewhere. A second lookup in between could
plan on one server and delete on another. A journal without addresses is refused too.
[`job.usecase.test.ts`](server/usecase/job.usecase.test.ts) counts the lookups.

[Journal lines](server/repository/job.mapper.ts) are ASCII, so a crash cannot cut a character and any other byte proves
damage. The first append after a restart cuts a torn end away; writing behind it would damage the middle of the file.
A lost line leaves the others whole, so every line has a number, and [`ReadJournal`](server/usecase/journal.usecase.ts)
accepts only 0, 1, 2 and so on. A journal with a missing, repeated or moved line never resumes: a lost result would
delete a file that someone has put back since. Only a torn last line is forgiven.

[Journal lines](server/repository/job.mapper.ts) use a native JSON fast codec and fall back to the Schema codec for any
shape the fast validators do not recognize. Both paths must accept and reject the same lines and produce the same
bytes, including ASCII escaping, optional keys and unknown-field stripping; the differential tests in
[`job.mapper.test.ts`](server/repository/job.mapper.test.ts) keep them equal. A plan is written in synced batches of
up to 10,000 lines. Each batch is synced, and an unsealed file is never a plan, so the larger batch only reduces
fsyncs and does not make a plan durable sooner than its return.

The [worker](server/usecase/work.usecase.ts) reads a destination back before it counts as copied, and looks at both ends
again right before each delete. The source must still be the planned version, and the copy must be the verified version
with the metadata that the source has now. Each guard has a second one behind it, so removing one may break no test alone.
[`work.usecase.test.ts`](server/usecase/work.usecase.test.ts) fails a move at every request, alone and while someone
else writes to either end between any two requests, and kills it at every journal line. It exempts only what the race
notice covers, told from the log of requests.

Only an outcome that is really unknown is recovered by looking. A failed look before the request leaves no doubt, since
nothing was sent (`OnRecord` in [`step.usecase.ts`](server/usecase/step.usecase.ts)). A clear refusal is recorded as `Refused`, which takes
the intent back; otherwise a later try would take another writer's equal bytes for our copy and delete the source. An
attempt belongs to one destination and one source version: when Keep Both picks another name, the doubt about the old
name ends (`ApplyEntry`), and parts of an upload are used only for the object they were sent for. A
recovered copy must also carry the metadata, since equal bytes without it would lose it. A folder's marker goes only when
the one at the destination carries its metadata, apart from the content type, which every provider sets differently.

One change of an object runs at a time, in jobs and uploads alike (`alone` in
[`registry.usecase.ts`](server/usecase/registry.usecase.ts)). Garage ignores conditions, so the last look and the write
must be one step at least for everyone in this process. A delete that relies on a copy holds both objects from its last
checks through the request, or a browser could replace the copy in between. Several objects are taken in the order of
their names, so that two callers cannot wait for each other. Uploads do not queue with whole jobs, because an upload would
then wait for a job that waits for its user.

What an upload needs is taken in one order: its place in the upload (`MakeFlight` in
[`signal.usecase.ts`](server/usecase/signal.usecase.ts)), the part, the object, and memory last. Whoever holds memory
waits only for its browser and the provider. Otherwise copies of a part hold all memory while they wait for a finish
that needs some to recover. A finish or abort also cuts short the requests it makes useless.
[`transfer.usecase.test.ts`](server/usecase/transfer.usecase.test.ts) tries random orders of calls.

Only the request that changes something is uninterruptible, together with the journal line that names a new multipart
upload. A cancel or a stop waits 2 seconds for a request in flight (`patient` in the worker), because R2 was seen to
leave a copy unanswered for minutes. The request goes on without the job, keeps its locks until it ends, and refreshes
the listing then. A part or an upload id that arrives late is aborted. A delete left behind may still work too, and the
job says so.

A request without an answer may be carried out at any later time, and a HEAD that finds nothing proves nothing. So its
object is reserved: nobody but the same job may write there, or a move could end with its only copy replaced. The
planner, uploads, new folders and Keep Both ask `reserved` in
[`registry.usecase.ts`](server/usecase/registry.usecase.ts), and every request asks again under its lock.

- The Intent, on disk before each request, is the reservation. `Unanswered`, `Answered`, `Refused` and `Done` end or
  shorten it before the lock is released, and a restart reads the same lines (`ReservedBy` in
  [`journal.usecase.ts`](server/usecase/journal.usecase.ts)). An Intent alone lasts as long as a request may take and
  an hour more.
- **Only an answer or the time ends it, never a Done**, which may rest on a look alone. The journal therefore owes an
  `Unanswered` for every request that nobody waits for any more, also when the disk refused that line or the program
  stopped first. `write` puts what is owed before any other line (`OwedBy`), and until then it counts in memory.
- It ends when the provider answers, or `TransferLimit.LATE_MILLIS` (one hour) after nobody waits any more. **The
  remaining risk:** a provider that carries out a request later than that can still replace or delete what is there. No
  provider states a limit, so no number is certain.
- It covers one key in one bucket, with all its spellings, never a folder. Like the lock it goes by the bucket's name
  alone, since two remotes may be one server. The same name on another server is then reserved for nothing.
- A delete is refused like a write, for the same names, or a late one could remove a file that came since. That an
  object is missing, or that an equal one is there, never counts as the answer.
- Nothing is sent once nobody waits for it, also when a slow disk was still taking the Intent (`StillWanted`). The
  Intent is then taken back, so it reserves nothing. Only the finish of a browser's upload is sent all the same: its
  own call sees it through, and a browser that leaves still gets its file.
- The job itself may go on. An equal object with the same metadata is its own copy only while the name is reserved, or
  under the very lock of the request that wrote it (`under` in the worker). Otherwise it is a conflict and the user is
  asked. So resuming after a cancel can ask about the few files that were on their way. The look right after a write is
  retried under its lock; when it still fails the item fails, because a later look proves nothing. The journal then says
  `Answered` at once, or a restart would take the request for one without an answer.
- A source is deleted only when the copy is exactly the version that was verified. A late second write by the same job
  changes that, so the source stays.
- Lines of version 0.1.0 have no time. The last change of the journal's file stands in for it, and the first line
  written after them records that end, since writing changes the file. Such a guess keeps others out, but never proves
  that an equal object is the job's own (`guessed`).
- Dismissing such a job hides it and keeps its record until the hour is over. A damaged record cannot be marked, so it
  cannot be dismissed before. A new folder gets a hidden record of its own, for the same purpose.
- A cancel of a browser's upload still waits for the part or the finish on its way.

A stop ends the process after 8 seconds at the latest
([`stop.bun.adapter.ts`](server/adapter/stop.bun.adapter.ts)), within Docker's 10. An upload or a new folder without an
answer would otherwise hold it for minutes. This loses nothing that the Intent does not reserve.
[`stop.bun.test.ts`](cmd/stop.bun.test.ts) stops the real server that way, and
[`reservation.test.ts`](cmd/reservation.test.ts) holds the rest.

Known limits, left as they are:

- Someone who changes only the metadata of an object, within the second in which Find3r planned to delete or replace
  it, is not noticed. Size, ETag and time stay the same, and nothing else in a listing would tell.
- A rename between two Thai spellings of one name may keep the source on Garage when both ends are written within one
  second, because the copy then looks like the same object. This is the safe mistake.

The race notice stays for copies inside one remote and for Replace even where every guard is proven, because neither
can carry a condition for the destination. Two more moments belong to other programs alone: after the last look before
a delete they can still replace the copy, or write the same bytes with other metadata to the source.

Replace covers the object the user saw, at planning or in the question. Anything that came later is asked about again.
Keep Both writes the item's line a second time with the free name before using it, because a resumed job must look at
the same name.

The user agrees to one version, by answering one question. Every question has an id of its own, new also when the same
item is asked about again, and an answer names it. A late or repeated answer is refused, since it was given to another
file: the bytes and the size may be the same. This holds for jobs, for "every conflict" and for uploads, where the
question comes with `ObjectConflict` and its answer is good for one upload. Clients keep ticks and answers by that id,
never by item. A restart forgets open questions and asks again.
[`work.usecase.test.ts`](server/usecase/work.usecase.test.ts) sends answers late, twice and in the wrong order while
someone else writes.

A file of one part is stored by one PutObject when its bytes arrive. Its conflict is kept for `UploadFinish`, the call
that asks the user. After a lost completion the object is compared with the digests recorded for the parts; if it is
something else, the upload ends as `uncertain`, because nobody can tell whether ours was there in between. An upload
that hears nothing for 30 minutes ends by itself and its parts are removed, since no listing shows what they cost. Its
record stays and offers to choose the file again. A download is refused when GET describes another object than HEAD did.

Browser uploads are jobs too. `JobUsecaseLayer` and `TransferUsecaseLayer` share one registry and one byte budget only
because both name the same layer constants; a fresh copy would split them. `transfer.usecase.test.ts` checks it. The
budget serves in order of arrival, since a plain semaphore lets small parts starve large ones, and it must never be
nested. An object whose parts would exceed the budget, above about 2.4 TiB, is refused.

See [Jobs](plan/spec/finder/spec.md#jobs-copy-move-rename-delete-native-transfer).

## Listings

The server owns order, filter and selection because S3's byte order is not Finder order and a browser cannot hold
250,000 rows. Clients ask for windows of one revision and act on keys. `ListingWatch` is what keeps a listing
loading, so a closed view costs nothing. Folder jobs never read a listing, whose caps would leave objects behind.

Listing RPC frames are the hot path: a 500-row `ListingWindow` crosses the wire on every scroll, and `ListingCheck` and
`Selection` carry up to 1,000 keys. Their schemas use [`FastJson`](shared/dto/codec.dto.ts), a declaration whose JSON form
is already its canonical object shape: the fast path checks field order, types, ranges and canonical keys in plain
JavaScript, while any unusual or invalid value falls back to the original schema's JSON codec. The fallback keeps field
stripping, transformations and schema errors exactly as before, and `Schema.make` preserves tagged-union helpers. Wire
bytes stay identical; [`listing.dto.test.ts`](shared/dto/listing.dto.test.ts) and the golden frames enforce it. The JSON
transport itself is the floor, so this removes the schema walk rather than the parse or stringify.

A reload is read and sorted beside the old rows and replaces them in one step, so a window never mixes two states.
Sorting yields to the event loop. In a run without network latency, 249,999 rows loaded and sorted in 0.5 s with no
stall above 5 ms.

A freeze takes exactly the rows it was asked for, at that revision, and answers with the range it took. It stops at the
end of what is loaded, so the range may be shorter than the request, and a client must highlight the answer.
See [Listing](plan/spec/finder/spec.md#listing).

`ListingCheck` finds up to 1,000 named rows in one pass over one revision, since a call for each would walk the rows a
thousand times. "Not there" may only mean "not there yet", so the answer also says whether the listing had finished:
it is in one of `FinishedPhase` and no reload is due, not even one that has yet to begin. A client lets go of a key
only on a "not there" from a finished listing. A failure says nothing about any key.

**A folder opens at once with the rows of the last look, and those prove nothing.** `Listing.seen` says when they were
read. The provider is asked again as soon as somebody watches; until it has answered, `ListingCheck` finds nothing and a
freeze waits. If the rows are the same, the revision stays, so that nothing on screen moves. A client therefore asks
again when `seen` goes, whatever the revision says, and starts the clock of a freeze only then. On a copy one may open,
preview and select, and nothing else: an object may be another one by now under the same name. A folder of a
copy also refuses what is dropped on it, and does not pass it on to the folder around it. Rows that were read again
are never a copy again under one listing, so a client drops such news as late. Enforced by
[`listing-copy.usecase.test.ts`](server/usecase/listing-copy.usecase.test.ts), `reduce.usecase.test.ts` and the window's
`tests/proof.rs`.

A listing is sorted whenever loading rests: complete, paused, full, crowded or failed. While it loads it is in the
provider's order and has no groups. One predicate says so for every caller, because two of them once disagreed.

The server makes the groups, since a client holds windows of rows and cannot count. Offsets count rows and never
headers, so ranges, freezes and jobs do not know that groups exist. Groups travel with the revision, but labels such as
"Today" may change at midnight under the same one: a new revision would drop the user's selection. So no client may
remember groups by revision alone. [`media.usecase.ts`](server/usecase/media.usecase.ts) alone knows kinds and their
groups.

Background refreshes are coalesced, because a running job changes folders far faster than anyone can read them. The
worker marks locations dirty and flushes them after fifteen seconds without another change, or after thirty seconds
of continuous changes, and always forces every changed location at the end, including after a cancel or a late request.
A manual `ListingRefresh` never waits for this. The listing coalesces again: a background reload may run at once for
the first change, then waits three seconds of quiet or twenty seconds at most before the next. `ListingCheck`,
freeze and the cache keep reading stale and dirty throughout, so no pre-change copy is shown as current. A reload
whose rows are identical to the shown ones skips the cache encode and save; only a real change writes a new copy.

## Views

Settled in [view.md](plan/spec/finder/view.md); the desktop window's own reasons are in its [RULES.md](app/desktop/gpui/RULES.md).

- Each folder on screen is a pane with its own listing. The window has one selection, owned by the active pane, so an
  action can never reach rows of two folders. Entering another pane clears it and releases its manifest.
- While windows of two revisions are held, a stale row is hidden when a newer window holds its key. `RowDrawn` keeps
  that lookup as an index built lazily per immutable `pane.page` array and invalidated by listing id or revision, since
  the arrays are replaced rather than changed. It walks only the kept windows (at most `KEEP x PAGE` keys) and chooses
  the higher age, then the lower page number on a tie. `pane.usecase.test.ts` compares it with the original scan over
  random pages, duplicate keys, ties, empty windows and listing changes.
- At most eight listings are open, and all are watched: one that nobody watches neither loads nor hears of changes. The
  farthest from the active pane closes first and opens again when it is entered.
- A child folder opens after 150 ms of rest, or at once on a click. Without the rest, holding an arrow key would list
  every folder on the way.
- An action takes exactly what is highlighted when it is chosen, and a confirmation names what it holds: count, size and
  first names, never the present selection. The names come with the plan (`JobPlan.root`), because what was chosen may be
  gone from the bucket by then. An open one is not cancelled by a refresh, or nobody could delete anything in
  a busy folder.
- Named rows are checked against every revision with one `ListingCheck`. A row is let go only when it is missing from a
  finished listing; a failure says nothing about any row. No action uses the selection before that answer. The wait is
  limited, repeated a few times, and then said with a way to try again. An order or a filter that never comes is
  treated the same way.
- At most one check and one freeze are open, and one order request per listing. A newer request ends the older, and so
  does leaving what it was about. An unwanted freeze is waited for briefly, because only its answer names the manifest to
  release.
- A drag carries its own source from the start, and a drop is refused unless the settled selection still is that source.
  Rows are drawn by object and not by place, and a click counts only for the row that was pressed, since rows move while
  a button is held.
- One pure function in each app maps rows and headers to lines. Both are tested against
  [`section.json`](app/parity/section.json), and neither walks over all rows.
- A look holds for all folders. Every part of it is decoded by itself, and a bad one gives its default: a remembered
  look must never stop the app from starting. It holds no filter, no selection and no secret.

## Previews

The server decides how much of an object is read, after a HEAD and before the read, on RPC and HTTP alike. Only the
gallery reads without being asked, so it has the smallest limits. A cut copy has a slot of its own, so another app is
never given one. The gallery's strip shows icons by kind and reads nothing.

An object may be replaced between its description and its fetch, and a short text may become a long video. So a
description has a `version`, and a bounded request must send it back. When it is no longer true the server answers
`ObjectChanged` before it reads, and the client describes again. The ETag alone would not do: the same bytes stored with
another type keep it.

Copies for previews are temporary and hold at most `PreviewLimit.COPY_BYTE` together; the least recently shown go first.
The helper cannot know when the app has finished reading, so the last few stay whatever they weigh.
What has to go is chosen and forgotten in one step and deleted afterwards. A choice that waited for the disk could delete
a copy that was shown again meanwhile.

A copy is used again only while the whole described version is the same and its ETag is strong. A weak or empty one may
stay when the bytes change, and then every request reads the object again.

A provider that follows RFC 9110 13.1.1 matches no weak ETag in `If-Match`. So reads that only show something leave the
condition out for a weak one. Nothing is lost, because every answer is compared with the version that was asked for.
Jobs send it as before, and there such an object fails as changed.

Open in App gets a file of its own. The user may edit it there, so no preview shows it and nothing writes to it. Opening
the object again gives a new file: size and time cannot prove that the last one has not been edited. Such a file is
read-only and lies in `DATA_DIR/open`. It arrives in `DATA_DIR/partial` and gets its place only when it is whole and its
note in `DATA_DIR/gift` is durable. So no name ever says what may be deleted: an object can have any name, also that of
our own temporary files. Each file is judged by itself, from a list of what is directly in its folder. No symlink is
followed: one is kept as a link, and the file it leads to keeps its mode. At the end, and at the next start after a
crash, it is deleted only if its size, time and content are what we wrote; anything else, or anything uncertain, moves
to `DATA_DIR/kept`.

Every such file stays until the program ends, so before each one the disk must have room for it and for what is still
arriving, and `PreviewLimit.RESERVE_BYTE` more. Otherwise it is refused. Older ones never go to make room, because an
app may have them open.

On Windows such a file also carries the mark of the web, `Zone.Identifier`, as a browser would set it. Office then opens
it in Protected View and Windows warns before it runs a program. It is written before the time is recorded, because it
changes the time, and the file would count as edited. When the mark cannot be written, the file is not given: a silent gap would look like a file of the user's own.

## Parity

Apps drift apart when each claims its own features. So [`scenario.json`](app/parity/scenario.json) says what a person
does and what is then seen, every real interface plays it, and `bun run check:parity` alone judges. Orders and groups in it
are recorded from the real `ListingUsecase`. In every app each command must name its feature or the code does not
compile, and a feature without a scenario fails. A difference is declared in
[`feature.config.ts`](shared/config/feature.config.ts) with a reason, and must fail in exactly the declared way: a gap
that has been closed fails too.

`windows` is a platform of its own, with the gaps of `mac` from one shared list. The two are the same code, but keys, the
upload dialog and the title bar differ, and a single "desktop" would pass after a run on either. A player reports the
system it runs on, so `check:parity windows` fails on a Mac and `check:parity mac` on Windows.

Each app is judged alone against the same expectation, so no job needs two. In
[`build.yml`](.github/workflows/build.yml) a unit test job judges the web app (`check:parity web`) and the Mac job the Mac
app (`check:parity mac`), with what its `cargo test` has just built. A change to the scenarios or to the check starts both
([`ci.ts`](cmd/ci.ts)). The players in Vitest and in `cargo test` only write down what they saw and pass whatever it is,
so a green test run alone says nothing about parity. Without a name, `bun run check:parity` judges the web app and the
desktop app of the computer it runs on.

## Secrets

Credentials are redacted in memory, sealed on disk and bound to the remote's id and endpoint. No response schema has
a field for them. The master key's source is recorded once and never switched, because a new key beside old
ciphertext destroys the credentials for good. [`vault.usecase.ts`](server/usecase/vault.usecase.ts) lists the cases.

A remote that a running or interrupted job uses keeps its address and cannot be removed. Other jobs do not hold it,
because each is bound to the addresses it was planned for (see [Jobs](#jobs)). [`address.usecase.ts`](server/usecase/address.usecase.ts) blocks metadata hosts by
name and by number, but not a public name that resolves to one.

**One button connects and saves.** `RemoteConnect` asks the provider with what is in the form and saves only when that
worked. There was a separate Test before, and people saved without it and then met an empty sidebar. With bucket names it
lists one object of the first bucket, because a key for certain buckets may do nothing else; without, it lists the
buckets, and a refusal there asks for names instead of saving a remote that shows nothing. A new name alone needs no
network. "Save Anyway" uses `RemoteSave`, and shows only when the provider was the problem: a VPN may be off. The call
runs outside the lock, so that a slow provider holds up no other remote.

The form asks for what a provider needs beside the key and folds away the rest, unless it differs from the usual. Presets,
help and advice exist once, in [`remote.config.ts`](shared/config/remote.config.ts), and the desktop app reads them from
[`provider.json`](app/parity/provider.json). What people paste is made into what is meant before it is checked
([`address.usecase.ts`](client/usecase/address.usecase.ts)): a bare host, a Cloudflare account ID, a bucket behind an
address. The form then shows what was understood. Signing in through the provider's site was left out: S3 has no such way,
and each provider would need its own app registration.

A login attempt is counted before the password is compared, because parallel guesses would all pass a later count.

**The configured web password is compared through a SHA-256 digest, not Argon2id.** The digest of the NFC-normalized
password is built in memory at startup, and each login digests its candidate and compares the 32 bytes with
`Mac.timingSafeEqual`. Both sides normalize to NFC because keyboards compose accents differently. A memory-hard KDF
only makes sense for a stored hash: the operator password is already in memory as plaintext and the digest is never
written to disk, so Argon2id only added about 450 ms to every web server start and login, much worse on slow devices.
Online guessing stays bounded by the per-client attempt limit counted before the comparison, and parallel guesses are
bounded too. If a persisted password hash is ever added, it must use a password KDF, never this digest.
[`session.usecase.test.ts`](server/usecase/session.usecase.test.ts) provides a KDF that fails if called and checks NFC
and Unicode matching.

**No key goes into the system's password store any more.** macOS ties a Keychain item to the signature of the app that
made it, so every new build asked again, and people found that worse than what it guarded against: any program of the
same user can read the data itself. The key is `master.key` beside the database, 32 random bytes as hex, on every system.
Whoever copies the whole folder can therefore open it. The web app says so, because a volume is often copied. The desktop
apps do not, since nobody there could act on it. A key supplied through the environment still wins and is never written.

A version before 0.4 may have left its key in the Keychain or the Credential Manager. [`vault.usecase.ts`](server/usecase/vault.usecase.ts)
reads it once, checks its fingerprint and keeps it as `master.key`. When the system refuses, nothing has changed. Without
remotes it is not asked at all. The old item stays there; deleting it could ask a second time.

See [Remotes and secrets](plan/spec/finder/spec.md#remotes-and-secrets).

## Data directory

The desktop app keeps it in `~/.config/find3r`, on Windows too ([`data.config.ts`](server/config/data.config.ts)), and
`FIND3R_DATA_DIR` names another one. The user chose one place for every system. `XDG_CONFIG_HOME` is not read, since a
window started from the Dock would not see it and would open another folder than a terminal does. A classic roaming
profile of a Windows domain copies this folder with the key in it, so README names the way out. A `.gitignore` keeps the
folder out of a repository of somebody's settings.

**What must last is in `find3r.db`**, and the desk, the journals and the gifts stay files. Approved by the user on
2026-12-24:

![Two tables in find3r.db and one in cache.db](docs/diagram/storage.svg)

- **A remote is sealed as a whole**, bound to its id, so the file does not even show the name of a server. The seal of the
  credential, bound to id and endpoint, stays inside. Enforced by [`remote.repository.test.ts`](server/repository/remote.repository.test.ts).
- **The encryption is ours, above SQLite.** Measured on macOS 27: Apple's SQLite, which Bun uses, takes `PRAGMA key` without a word and
  writes plain text.
- **`synchronous = EXTRA`, `fullfsync` and `journal_mode = DELETE`**: a save that returned survives a power cut and leaves one
  file to copy. It costs about 1 ms. `secure_delete` wipes what was removed.
- **A database of a newer version, of another program or a damaged one is refused and left alone**, never made anew. Whose it
  is, is read from the file's header without opening it, since closing a database already moves its log into it. Enforced by
  [`adapter.bun.test.ts`](cmd/adapter.bun.test.ts).
- **The scope in a remote's document** changes when the remote is made, moved or gets another credential, so that nothing kept for
  the old one can ever show up for the new one.
- **A new store makes its tables with its first write, in the same transaction**, so a start does not pay a separate schema
  sync before saving `master.key`'s record. An existing database is left untouched, an empty new file is made directly under
  its final name, and `cache.db` is opened only when something first asks for it. Enforced by
  [`adapter.bun.test.ts`](cmd/adapter.bun.test.ts).

**What only saves time is in `cache.db`, and it may vanish at any moment.** It holds the rows of whole folders, the bucket lists and small previews. Damaged, of another version or
unwritable means empty, never an error, and nothing waits for a write. Everything in it is sealed and compressed, and the
names of its rows are keyed hashes, so the file tells no bucket and no key. An entry belongs to the `scope` in the
remote's document: another address or credential, or removing the remote, drops it. It is bounded by size, and the longest unused goes first. Enforced by [`cache.repository.test.ts`](server/repository/cache.repository.test.ts) and
[`remote.usecase.test.ts`](server/usecase/remote.usecase.test.ts).

The bytes of each kind are kept in memory beside the database and loaded with one `GROUP BY kind, total(size)` at every open, so a write checks the room in O(1) instead of scanning every row. Every successful write, replace, move between kinds, drop, clear, retain and renew keeps those totals exact; any SQLite error marks them stale, and the next use reloads them from the table before trusting them. When a kind exceeds its room, `trim` removes the least recently used prefix that brings it back under the limit, all in one transaction and one `DELETE`, and returns the bytes removed. Only the room of the kind just written is trimmed. The table layout is unchanged, so the cache format stays at version 1. Enforced by [`cache.suite.adapter.ts`](server/adapter/cache.suite.adapter.ts) and the Bun cache tests in [`adapter.bun.test.ts`](cmd/adapter.bun.test.ts).

Copies wait for one writer, and that queue is bounded by weight as well as by count (`CacheLimit.WAITING` and
`CacheLimit.WAITING_BYTE` in [`cache.config.ts`](server/config/cache.config.ts)). A waiting listing weighs 1 KiB for
each row, a bucket list 256 bytes for each bucket, and a preview its byte length, since the row objects and buffers are
what sit in memory while the writer encodes, compresses, seals and writes. When either bound is passed, the oldest
waiting copy is forgotten until both fit, except that the single newest copy always waits even when it alone is over the
budget. A task that is already running is never evicted; dropping, clearing, renewing or replacing an address releases
its weight at once. Listing rows are encoded in slices that yield every 2,048 rows, so a burst of large folders or
previews drops old copies instead of piling up gigabytes while the writer drains. Enforced by
[`cache.repository.test.ts`](server/repository/cache.repository.test.ts); the queue benchmark and memory matrix live in
`.eval/10wh/cache-queue/` (ignored).

A bucket list has no revision and nothing is done to its rows, so `BucketRecall` is a call of its own beside `BucketList`: a
client sends both, shows the older answer until the provider's is there, and keeps it when that one fails.

A preview of up to 8 MiB is reused only when a HEAD of just now names the same version with a strong ETag
([`shown.usecase.ts`](server/usecase/shown.usecase.ts)), so it is never older than the row beside it. Downloads and Open
in App always read from the provider. Browsers still keep nothing.

Each request of ours that may change a folder runs inside `ListingUsecase.write`. The copies of the folder and of all
above it go before the request, since Find3r may end before the answer comes. They are those of
the present credential, even when a job goes on with the one it began with. Rows that were asked for before such a request
ended are neither kept nor shown as a copy, however late they arrive: every load remembers the turn at which it was asked
for. Only the last 10,000 changed folders are remembered; for all others the latest forgotten turn counts. A request that
was given up may still take effect. A copy read in between is then as old as after a change by anybody else, which is
what `seen` says, and the next look corrects it.

A scope that ended is refused from then on, and is looked at again after each wait, because a late answer would otherwise
bring back what was wiped. A list of buckets is asked for again when the remote was saved meanwhile. Both clients count
the editions of a remote for the same reason, and saving one takes its buckets and folders off the screen and opens the
place anew. Another window learns of it with its next request. Enforced by [`listing-copy.usecase.test.ts`](server/usecase/listing-copy.usecase.test.ts),
`main.test.ts` and the window's `tests/window.rs`.

**An older version's data moves at the first start, and each step can be the last one before a crash.** In its old
folder, under its own lock, `vault.json` first becomes a mark that stops older versions and keeps the record it replaces, so
that nobody can change a remote between two tries. Then everything goes into the database in one transaction and is read
back, only after that the old files go, and at last the folder is renamed. A folder that cannot be renamed, such as one on
another disk or with a file open on Windows, is used where it is. In the old place stays a `vault.json` of version 2: an older
Find3r takes that for a damaged record and stops, instead of starting empty. Each start puts it back if it is missing, also over the
record of an older version that started right after the rename, unless that one still runs or has remotes of its own by now. There is no way back other than to add the remotes again. Enforced by
[`place.usecase.test.ts`](server/usecase/place.usecase.test.ts), [`vault.repository.test.ts`](server/repository/vault.repository.test.ts) and, with a compiled
helper, [`helper.bun.test.ts`](cmd/helper.bun.test.ts).

The lock is one the kernel drops when its process dies, taken through
[SQLite](server/adapter/file.bun.adapter.ts), which must be able to write the file: on one it may only read, its
exclusive lock keeps nobody out. There are two such files, see "Reports" for why. A file with a process id cannot be judged stale in a container, where
every id is 1. Everything in the directory is private from its first byte, whatever the umask or the folder above says.
Whoever holds the lock closes what is already there and open to others, such as a restored backup. A
`master.key` that another user owns cannot be closed. On macOS and Linux Find3r starts all the same, because refusing would lock people out
after an update, and logs the command that repairs it. The app cannot show that without a new warning in the contract. The
directory itself stays as the user made it and shows only our own fixed names.

[`Privacy`](server/adapter/privacy.adapter.ts) alone makes and judges what is private. On macOS and Linux that is mode
0700 for folders and 0600 for files. On Windows it is an access list that lets in the user and `SYSTEM`, nobody else,
and takes nothing over from the folder above.

- **`chmod` never counts as proof on Windows.** Measured there: every mode reads 666 or 444, and `chmod` only sets the
  mark "read-only". So the list is read back from the disk and judged (`IsClosedList` in
  [`access-list.adapter.ts`](server/adapter/access-list.adapter.ts)), and whatever the judge does not know counts as open.
- **The owner and the folder above count too.** An owner may change the list at any time, so it must be the user,
  `SYSTEM` or, for one of them, the administrators, who own what an administrator makes. A list that takes over from the
  folder above is only as closed as that one. Closing something therefore protects its list and takes it back from any
  other owner. What apps put into our folders inherits from them and is not judged.
- **On Windows a `master.key` that is not private is refused, a link too.** It is judged and read through one handle, or
  somebody could exchange it in between. macOS and Linux read it all the same and only warn, as above: there a link is
  how containers hand over a secret. Since a link was passed over in silence, they now warn when others can read its
  target.
- **A key over 4,096 bytes is refused, spaces included** (`SecretSize`). Windows reads one byte more than that and no
  further, so a huge file cannot stall the start, and nothing behind a key goes unseen.
- **Files and folders are made with their list, not closed afterwards**, since a moment is enough to open a file. The
  content follows only after the check. A disk without owners, such as exFAT, accepts the list and ignores it, so what
  was made there is removed again and the write fails. A `master.key` that others can read is worse than no start.
- **The lists go through `advapi32` with `bun:ffi`** in [`windows.bun.adapter.ts`](server/adapter/windows.bun.adapter.ts).
  `icacls` would start a process for each file and can only act after the file is there. The live suite asks `icacls` for
  a second opinion. Accounts are named by number, because their names depend on the language of Windows.
- **A closed folder on Windows does not protect what is in it**, since most accounts may pass through any folder. Closing
  one therefore passes the list on. Rights that somebody gave directly to a file in it stay, except for our own fixed
  files, which are closed one by one.

On macOS `fsync` leaves data in the drive's cache, so [`durable.bun.adapter.ts`](server/adapter/durable.bun.adapter.ts)
asks for `F_FULLFSYNC`. It costs about 3 ms per write. Windows syncs a folder only when it is opened for writing, which
macOS refuses, and a share may refuse it altogether. So there a folder that cannot be synced is no failure.

## Updates

**An installed desktop app may download an update after consent. Only the user can authorize a restart.**
The web app can reload after the administrator changes the server. It never installs server software.

- `automatic` starts undecided. Ask once, after the first remote, below the sidebar, after any report question.
  Previously agreeing to daily checks does not allow downloads. The separate download preference starts off. Checking
  manually and downloading one offered build are separate actions. Turning off automatic checks also stops background
  downloads. `FIND3R_UPDATE_CHECK=false` overrides all of these choices. Count failed daily attempts too.
- For the web app, the server alone asks GitHub about a published version. [UpdateUsecase](server/usecase/update.usecase.ts)
  checks the fixed latest release and package addresses with two HEAD requests. No tab sends a request to GitHub. A
  release being available does not mean a server has been upgraded. Each connection epoch gets a fresh authenticated
  AppStatus. Compare both the version and, when available, the web bundle identity against the running page. The web
  build writes that identity next to the script because a container has no source map. Show a reload link only while
  online and idle. Neither a reconnect nor a change of version may reload a tab on its own.
- The shared [desktop updater](app/desktop/gpui/src/update/mod.rs) runs outside the UI thread. It owns release discovery,
  downloads and staging on both lines, which keeps the policy independent of Bun and Blood. The helper keeps control of
  its data and jobs. The window never asks two checkers about the same release. Preserve the choice in `update.json`.
  A withdrawal interrupts even a stalled network request. Drain pending preference writes on normal exit.
  Dismissing the offer keeps the verified download. Reclaim only an unlocked partial file in the channel cache.
  The [cleanup test](app/desktop/gpui/src/update/test.rs) explicitly unlocks the file before simulating a restart.
  When macOS launches another process concurrently, closing the test handle alone can leave the lock held briefly.
  Skipping refers to one commit, since Edge can reuse a label.
- The window knows its own channel, target and first-parent position. Verify a bounded signed document against that
  channel's pinned public key before parsing the release. An adjacent checksum alone would allow the same publisher to
  replace both files. Accept only the fixed GitHub repository, expected tag, newer build and exact package name, size
  and digest. Reject downgrades even when a version is repeated. A remote answer supplies no URL, command or path.
- Before restarting, stop admitting new work, drain outstanding requests and ask the helper for a fresh list of jobs.
  An `Exit` or a `ClientProtocolError` naming a request ends its wait. Dropping the caller or receiving an unscoped
  defect cannot prove a write has stopped. [Service tests](app/desktop/gpui/tests/service.rs) cover this distinction.
  Pending work and conflicts must remain usable. Flush the desk before the helper exits. Only replace an owned, writable
  installation after checking its entire layout and the staged helper. On Mac also require Developer ID, the expected
  team and identifiers, and Gatekeeper acceptance. A mixed or read-only installation needs a manual update.
- **Keep the Mac installer inside a complete copy of the signed app.** On Apple silicon a byte-identical copy of
  just the window failed signature validation without its sealed `Info.plist`. macOS killed it before it could answer.
  Keep the copy in its own private directory beside the installation. Preserve the bundle and quarantine attributes.
  Re-signing during installation would lose the release identity. The installer must outlive the original window,
  then remove only its own copy. Never sweep other installers, since a second window may still be preparing one.
- Swap the whole tree under a lock from outside that tree. Updating individual files risks a mismatched helper and
  window. Keep a backup until the new window paints a frame with a healthy helper. The replacement starts its update
  worker only after sending that acknowledgement. Starting on helper status alone could discard the verified download
  before a failed start, forcing the restored app to download it again. If startup fails, restore the old tree.
  A helper that died before that frame has proved nothing, even when the user starts the next one at once: `Opening` in
  [`upgrade.rs`](app/desktop/gpui/src/upgrade.rs) lets go of the download only once the installer was told.
  Downloads, installation and rollback never replace the user data directory.

## Reports

**Find3r reports its own bugs and a few counts to its developer, until the user says no.** On by default, because hardly
anybody turns such a thing on, and then a bug stays unknown. In exchange it says so first, and sends little.

- **Seen before noted, agreed or an hour old before sent.** `ReportShow` comes from the page or the window once the notice
  is really on the screen, so no notice counts in a hidden sidebar, below a long list or behind anything that lies over it. Until then nothing is even kept in memory. A clock that was
  set back makes the hour longer, never shorter. The notice stands at the foot of the sidebar and before the question about
  updates: two questions at once get no answer to either. Enforced by
  [`report.usecase.test.ts`](server/usecase/report.usecase.test.ts).
- **A no counts before it is saved.** [`report.usecase.ts`](server/usecase/report.usecase.ts) first drops what it holds and ends the request that is on its way.
  What a report had already picked up is dropped too, even when a yes follows at once.
  When the disk refuses the no, reports stay off, the file with the old yes is removed if that works, and the user is told.
  A file that cannot be read is a no.
- **Only defects become error reports.** A typed failure is an answer, such as a wrong key, and is at most counted. Both
  reach us through Effect's `ErrorReporter`, which sees each call by itself. Work that nobody waits for has to be `Watched`,
  or its defects reach nobody.
- **Counts and times are our own** (`Count`, `Time`) and not Effect's metrics, which would count whatever the user said.
- **Times and no tracing.** A span carries addresses and names and there are many of them. Three times answer what is slow:
  `app.ready`, `list.time` (from opening a folder to its first rows, not when they were in memory; one that was given up
  counts, or the slowest would be missing) and `job.time` (only of a job that ran in one go and asked nothing). They go out
  as distributions of milliseconds, rounded to two digits. At most 1, 40 and 9 of them are told at once, drawn by lot, so
  that a busy copy costs little and none pushes out another ([`pending.usecase.ts`](server/usecase/pending.usecase.ts)).
- **Traffic is only ever a total** ([`MakeTraffic`](server/usecase/pending.usecase.ts)): `transfer.file` and `transfer.byte` by direction, and
  `s3.request` for `list` and `head`. HEAD is how S3 tells an object's metadata, and whether a bucket is there, so there is no third one. Requests are counted where
  they are sent, so repeats and pages count and what came from the cache does not. A file counts once its copy has arrived: in
  the journal's `Done` (`countItem`), or when a gift or a whole download in the browser has ended. So its bytes are its size, without repeats, previews and
  checks. A copy between two remotes is both directions; one inside a remote moves nothing through us.
- **A total of bytes must not be the size of a file.** It is told only with ten transfers in it, in two digits and never finer than
  1,000. Fewer wait in memory, and are dropped at the end, so that `report.json` holds only what may be told. Whoever knew that all ten were
  one file could still work out about how large it is; nothing we send says so, and `PRIVACY.md` promises no more than that. Totals that are joined are rounded again, since
  two digits are promised. So bytes are about right and rather too low, and dividing them by files is wrong. Rejected: distinct names instead of transfers, which would bring keys into the one
  place that must hold none; bytes on the wire, which belong to no file; a distribution, whose values are single files.
- **Traffic leaves once an hour**, so that a total covers more and a busy copy costs little.
- **A yes is worth what its notice named.** `notice` in `report.json` says which one that was. Whoever agreed before times or
  traffic were named sees the notice again; the rest goes on, and nothing of the new is noted before that. Each level has its own moment
  (`shown`, `seen`, `traffic`), so that a new notice does not begin the hour of an old one again. A no stays a no, and takes back every level.
  Raise `ReportNotice` whenever more is sent.
- **The app says which notice it shows.** A tab may be older than its server, and nobody agrees to words they were not shown. Without a
  number it is `ReportNotice.TIME`, the last one before apps said so, and it is asked for no more than that.
- **An attribute is a word of ours.** What is no plain word is not noted, so a name that gets there by mistake stays here.
- **No text of an error ever leaves**, because it may name a file, a bucket or a key. The kind comes from a closed list in
  [`crash.usecase.ts`](server/usecase/crash.usecase.ts). A place in the stack counts only if its file is among those the build was made of, and the message
  is cut off before the stack is read, so that a file named like a line of a stack cannot get in.
- **No number for a user, a computer or a session.** `app.day` counts one for each day a copy runs, so their sum tells how
  many are in use. Rejected: a random number for each installation, which counts better and follows a person for years.
- **What Sentry adds is removed there.** We send no address and ask it to infer none, yet it guessed a city from the
  connection and kept it with each error. Only a rule of the Sentry project removes that (README, "Reports"), so whoever
  changes the project has to look at an event that arrived and not at what we send.
- **Our own envelopes and not Sentry's package** ([`signal.mapper.ts`](server/repository/signal.mapper.ts)). That one adds the name of the computer, what was
  requested before and more by itself, and turning each off is a list that grows with its versions. Two kinds of envelope
  are all we need.
- **The core sends, never the page or the window**, for the reason under Updates. Those two only tell it what broke
  (`ReportPage`, `ReportPanic`), and the core asks and limits as for its own defects. What they say is not trusted: the kind
  is one of the list, and a place counts only if the core finds it in our own source.
- **What was not told waits on the disk**, in `pending` of `report.json`. A desktop app is closed often, and lost its last
  minute each time. It lies in the file of the answer, so that one write takes back the yes and all that waits; a version
  that knows none of this drops it too. Rejected: a second file, which could disagree with the first. Damage to it
  changes no answer. Traffic is a list of its own in there: an older version throws away all of `pending` for one name of a
  count that it does not know, defects too, and would send an empty letter for a batch with nothing else in it. Where nobody may report any more it is thrown away at the start.
- **A defect is written at once, counts and times when Find3r ends.** The finalizer is registered before the work that
  sends, so it runs after that has ended, asks only the disk, and is over before the directory is unlocked for the next
  helper. A killed Find3r loses its counts and no defect.
- **Then the helper of a desktop app stays for a moment and sends from the disk**, for 2.5 seconds at most and only when
  something is due, because many people open such an app once a week. Defects go first, as one that arrives twice does no
  harm. Counts follow only if Sentry took something in this run, and none begins in the last second. A disk that refused
  the write has nothing to send. The web server does not do it: it seldom ends, and somebody waits for that.
- **The directory stays held until nothing can leave any more**, or a no to the next Find3r could be overtaken by a
  letter of the last one. So that nobody meets "in use" for opening Find3r again at once, there are two locks.
  `find3r.live` is given up as soon as the window has gone. Whoever starts takes it and waits for `find3r.lock`, for 9
  seconds at most. The helper that ends sees `live` taken, drops its request and goes. Beside a Find3r at work the first
  lock is refused at once, as before. Versions that know only `find3r.lock` are refused by it.
- **A window that an update opened ends its helper at once** (`FIND3R_LINGER=false`, set by the window alone). If the
  update is taken back, the old version starts right away and does not know to wait.
- Rejected: a background process or a login item, which would outlive the app for a few counts. Unlocking early. Another
  message to the helper, which older windows would not send.
- **A defect may be told twice, a count never.** A defect keeps its id and time, so Sentry can tell. It leaves once a day
  until somebody takes it, for five days. A count that nobody confirmed is lost, because one that arrives twice is
  wrong for ever. Only what certainly found nobody (no such name, nobody at the address) goes back; a network that swallows
  everything looks like an answer that is late. That is why what earlier runs left is sent only after something new was
  taken.
- **A panic of the window is written, then sent, before the core answers.** The helper ends with its window, so
  [`fault.rs`](app/desktop/gpui/src/fault.rs) waits for the answer, for two seconds at most. Sending it with the next start only
  would tell nothing of a window that dies at every start.
- **The page knows only lines and columns of the bundle.** The core looks them up in `web.map`, which lies beside the served
  folder and never in it. Bundle and map carry the same number, made of their content by [`page.ts`](cmd/page.ts), so a tab
  that is older than the server is not blamed on the wrong lines. `node:module` cannot read the map: it gives a place that is
  not mapped to the one before it. A page tells five defects at most, and the server listens to none before login, which would be a door
  for strangers. It opens a socket for each and is watched from beside the app, because a defect in our own code takes the
  window down, and the window's socket with it: seen in a real browser, where the worst defects were the ones not told.
- **Bounded for everybody.** Sentry's plan is shared by all copies. So a defect is reported once a day and five are at
  most, and that is saved before the report leaves, or a Find3r that fails at each start would use up the plan. Sentry's
  rate limits are obeyed, and after nobody was reached both the network and the disk rest for five minutes.
- **Every core reports alike, and tests say so.** `app/parity/report.json` holds what each must make of the same things,
  and [`report.scenario.bun.ts`](cmd/report.scenario.bun.ts) what a person, a network and a computer do to it. They are played
  against the real program with a receiver on this computer. The address is built in, so no shipped program can be led elsewhere. A core
  that reports passes both before it gets an address.
- **Only a release knows an address.** `release.yml`, and `edge.yml` for a release from `edge`, pass `FIND3R_REPORT_DSN` to the build, which
  [`cmd/report.ts`](cmd/report.ts) puts into the program. Blood has no flag for that, so
  [`edge.bun.ts`](cmd/edge.bun.ts) writes it into `build_entity.blood` and puts the file back. `collect` would not do as a sign, since pull requests try it too. The server is
  compiled with `--aot` as the helper is, and without a source map, because then the stack already has our own files, lines and
  columns. Every script that starts a packed program sets `FIND3R_REPORT=false`.
- **What we accept not to know:** the place of a panic inside a library, a crash that is no panic, an error of the page before
  login, a defect while Find3r starts or stops, the counts of a Find3r that was killed or whose network swallowed them, and
  the first start of all, which is over before anybody could agree.

**In Edge** the same is in [`report_usecase.blood`](edge/service/src/usecase/report_usecase.blood) and beside it. What an
`ErrorReporter` and a finalizer do in Effect is said there by hand: `settle_call` notes how each call failed, and
[`main.blood`](edge/service/src/main.blood) ends the task that sends, closes the jobs and only then lets the rest be written,
while the lock is still ours. Whoever changes the record holds the turn `report`, so memory and disk cannot part, and nobody
asks sentry.io while holding it. `STOP_SIGNAL` ends a request that is on its way when a no comes. The no is saved first and
answered only once that request is closed, so it outlives a Find3r that ends meanwhile, and nothing leaves
after the answer. Traffic is held by a service of its own, `Traffic`, which
needs no other: the S3 adapter writes to it, and only `Reports` reads it. Rejected: the adapter asking `Reports` through `Meter`, which gave
everything that sends a request the needs of the reports, and which Blood 0.0.22 does not compile. Edge has no uploads and
downloads by a browser, so there a file counts in the journal and as a gift.

## Help and selling

**Get Help opens a page of this repository, whose address is compiled in** ([`support.config.ts`](shared/config/support.config.ts)).
It is needed most when no helper runs, so an address that the helper tells would be missing just then. An installed copy
keeps its address for good, while the page behind it can be corrected at any time. So `SUPPORT.md` and `BUY.md` never move,
and no address of a shop or a mailbox is in the program. [`setting.test.ts`](cmd/setting.test.ts) holds the addresses.

- **Help is not blocked** by a sheet, a form or a dead helper, unlike the commands about files. Every banner of a helper
  that ended has it, because Settings cannot open there. The address carries no version: GitHub would see it.
- **Issues are for bugs, and no answer is promised.** Find3r is free for now, because a buyer would expect the personal
  support that nobody gives.
- **Buy is absent until something is sold.** `SupportSale` turns it on for each system, after `BUY.md` is written. Only a
  main release shows it: not Edge, not a copy somebody built and not the web app.
- **Nothing is locked, and there is no licence key.** The licence is MIT and every build is free to download, so a key would
  prove nothing. Its format could not be changed once sold, and shops differ in the keys they can hand out.
- **No reminder to buy yet.** It would need a clock, a file and calls to the helper for a page that does not exist. It
  belongs to the release that opens the shop.
- Turned down: signing the Windows app first. Microsoft's service takes neither individuals outside the US and Canada nor
  organizations of every country, and a new signature still warns until enough people have installed the app. It comes next.
- Turned down: moving the main line to Blood. It is smaller and lighter, which no buyer asked for, and changes too fast to
  hold their files. Look again once it has been stable for months and is faster with real transfers. Edge goes on as a
  prerelease and follows every release of `main`.

## A start that fails

The window learns why its helper ended from the exit code alone ([`start.config.ts`](shared/config/start.config.ts)). There is a code only where the user can do
something: 71 another Find3r is open, 72 the key is missing or another, 73 a newer version wrote the data. Everything else
ends with 1 and offers Restart. A frame on stdout was rejected, because the protocol begins only once the helper is up,
and text on stderr, because it is for a developer and may name paths. Real processes play each case in
[`start.bun.test.ts`](cmd/start.bun.test.ts).

## HTTP

[`guard.controller.ts`](server/controller/http/guard.controller.ts) holds the checks every route shares. CORS does not
cover WebSockets, so the upgrade compares Origin itself. Without a password, only loopback host names are answered:
a hostile name can be pointed at 127.0.0.1 and would otherwise count as the same origin. The session is checked on
the upgrade, before every call and on every content request, and its end closes the socket. Login attempts count per
connected peer, since forwarding headers can be forged; behind a proxy all clients share one count.

[`content.controller.ts`](server/controller/http/content.controller.ts) checks the inline allow-list again, although
the usecase decides, because one mistake there would run a stranger's script. A PDF alone goes out without the CSP
sandbox, since WebKit renders a sandboxed one blank. Bun sends every streamed body chunked and drops its
`Content-Length`, so browsers show no download total; a cut download still ends as a broken connection. Stored encodings pass through
untouched. A resumed download whose `If-Range` names another version gets the whole object.

## Local disk

Only the desktop helper provides `PathLayer`. The web server provides `PathAbsentLayer`, which refuses every path, so a
forged job cannot read the server's own files.

A download may take an hour, so Replace names the size and time of the file that the user saw. They are compared again
right before the rename, and another file there is a new question. No system call renames on a condition, so an edit
within that last moment can still be lost. The [disk suite](server/adapter/disk.suite.adapter.ts) checks the rest.

macOS and Windows differ in how a path is written, which names fit and which are one name. `HostName` in
[`host.config.ts`](shared/config/host.config.ts) stands for that, and every such rule is a pure function of it, so both
systems are tested on any machine.

- **A path is joined and cut only by [`path.dto.ts`](shared/dto/path.dto.ts)**, never with `/` or by text length: that
  gave `C:` for the folder of `C:\a.txt`, which means "where the program stands on that drive". An absolute path tells
  by its start whose it is, so no caller passes a host. The contract accepts paths of both, and the disk refuses the
  other's. `\\.\` and `\\?\` are refused, since they name devices and skip every check, and so is a later colon, which
  names a hidden stream of a file. Names below a folder have `/` on every host, as in the journal. Enforced by
  [`path.dto.test.ts`](shared/dto/path.dto.test.ts).
- **A name that the disk cannot hold is changed in the plan and refused by the disk** (`FitName` and `IsPlainName` in
  [`disk-name.adapter.ts`](server/adapter/disk-name.adapter.ts)). One refused name would refuse its whole folder, and
  `10:00:00.log` is an ordinary key. Measured on Windows: writing `a:b` makes a file `a`, and writing `NUL` reports
  success and leaves nothing. So the second barrier must stay. The plan refuses `..`, NUL and empty parts first, or they
  would get a name, and looks for collisions last, since two names may become one. The user is told with
  `JobNotice.NAME_FITTED` before the start.
- **NTFS folds other names than APFS**: letter by letter, no Unicode forms, and `ß`, the final sigma and the dotless i
  are letters of their own. The suite asks the real disk about each pair. On a disk
  that tells `A` from `a`, as on Linux and some Macs, the rule groups more than it must. That costs a question, while a
  pair it missed would cost a file.
- **Windows moves nothing over a file that is open or read-only.** A virus scanner opens every new file for a moment, so
  a refused move is tried again for about a second, and the file is compared with what the user saw before each try. A
  file that stays open is `denied`. The wait uses the real clock, because the live suites run on a test clock, on which
  it would never end.
- **A read-only file is unlocked before a move over it, and locked again if the move fails**
  ([`LockMark`](server/adapter/lock-mark.adapter.ts)). `chmod` goes by name and could lock a file that has just taken it,
  so on Windows the mark is changed through a handle, and only after the same handle has shown that it is still that
  file. One handle cannot stay open over the move: Windows moves nothing over a file with an open handle, whatever that
  handle shares. If another program moves the file away in that moment, it stays writable.
  So does a file on a disk that gives it no number of its own, as some network disks do, since nothing would tell it
  from another.
- **Neither system moves a folder onto one that is there.** macOS replaces an empty one, so a folder of ours claims the
  name first. Windows never replaces one, so the claim itself would be in the way.
- **A link is recognised before a file is opened.** Windows has no `O_NOFOLLOW`, and a junction needs no rights to make.
  Between the look and the opening somebody could still swap the file, which macOS and Linux rule out.
- **Known limit: a folder above the target can be swapped for a junction during a transfer**, by another program of the
  same user, which could write there anyway.
- **Known limit: a part of a path longer than 255 characters is refused**, on Windows as on the Mac, and not shortened.

## Web app

`client/usecase` decides everything and [`app/web`](app/web) only draws it. [`Finder`](client/usecase/finder.usecase.ts)
is one headless component whose whole state goes through [`Reduce`](client/usecase/reduce.usecase.ts), a pure function
that returns the next state and the orders to carry out. So every behaviour is tested without a page, and
[`main.test.ts`](app/web/main.test.ts) drives the assembled window against the memory layers.

- The window, with its socket and query cache, exists only while the session is open. The cookie is read at the
  upgrade, so a socket opened before login would be refused, and answers must not outlive the session.
- Effect UI gives an event to the innermost element that handles it, and to nothing else. A row must therefore not
  handle `contextmenu`, or the menu never opens; it selects on `mousedown` instead.
- Focus stays on the file area and rows are named by `aria-activedescendant`, because rows outside the viewport do not
  exist in the page. Folders above 500 rows paint their stripes per row: one tall background blurs.
- Every shortcut also answers to Option, since browsers reserve some Command keys. It is claimed only when it can do
  something, except Back and Forward, which would otherwise leave the app.
- The highlight must be exactly what an action touches. Named rows are remembered by key. A frozen selection is
  highlighted by offset, so it ends when the revision changes, even if the row count does not. A freeze or locate answer
  counts only for the latest request (`quest`) and the revision on screen; any other manifest is released. Select All
  names the rows listed here, because the server may have read more pages without a new revision, and the answer says
  which rows are highlighted.
  [`reduce.usecase.test.ts`](client/usecase/reduce.usecase.test.ts) checks this for answers in any order.
- An upload is a job with the same id, so the Activity panel joins the two lists
  ([`ActivityOf`](client/usecase/status.usecase.ts)). When the server has let go of an upload, the client does not abort
  it: that would delete the parts a second choice of the file could still use.

## Layers

`server/entity` holds types shared by adapters, repositories and usecases, since a usecase must not import an adapter.
Only entrypoints choose implementations. The desktop helper reports a failed start itself, on stderr: `runMain` writes it
to stdout, where the window expects frames and nothing else ([`start.bun.test.ts`](cmd/start.bun.test.ts)). Runtime APIs stay in `.bun` files so everything else is tested in memory.
[`lint/plugin.test.ts`](lint/plugin.test.ts) shows what is refused.

On Windows the same layers run, and each authority owns its own part: the window what is on screen, the helper the rules
and the secrets, Windows the storage and who may read it, GitHub the proof and the release.

![The layers of Find3r on Windows, grouped by who owns what](docs/diagram/windows.svg)

## Tests

A memory layer and the real implementation pass the same `.suite` file; otherwise tests would prove things about the
stand-in only. Bun files cannot load in Vitest, so coverage leaves them out and `deploy/smoke.sh` must exercise
them, together with `bun run test:live`. Keep them thin. See [Tests](plan/spec/finder/spec.md#tests).

`bun run test:live` runs unchanged on macOS and Windows. What differs is in [`stage.bun.ts`](cmd/stage.bun.ts), and a
test asks the privacy judge rather than mode bits. [`helper.bun.test.ts`](cmd/helper.bun.test.ts) compiles the desktop
helper and downloads names with it that Windows cannot hold, because a compiled program loads its libraries differently.
It also gives the helper a home folder as version 0.3 left it. The shared suites take an expected
error with `RefusalOf`, since `Effect.flip` reports a success as "Unknown error: undefined".

Two checks are too slow or need an account, so a person runs them:

- [`large.sh`](deploy/large.sh) crosses the 5 GB limit of a single copy for real. The part count in the new ETag proves
  that the server copied the parts itself. On a Mac, Docker keeps its volumes on a disk of its own, so the script
  measures that one and the one of the work folder, and stops when either runs low or cannot be measured.
- [`live.sh`](deploy/live.sh) runs the app's own layers against somebody's bucket. [`fence.ts`](cmd/fence.ts) sits between
  the repositories and the S3 adapter and makes a random prefix look like the whole bucket. That is why even the guard
  probe, which writes at the root, stays inside. It notes a key before the write, since the answer may be lost, and
  removes only what it noted. An upload whose id never arrived is found by listing, so a list that cannot be read is a
  failed clean-up. Beginning an upload changes no object, so its key counts as ours only from the completion on. What
  was below the prefix before is refused to every write. Job workers write on their own, so [`run.ts`](cmd/run.ts)
  ends them before the clean-up. [`run.test.ts`](cmd/run.test.ts) stops a run at every request. Nothing is written
  unless the provider clearly says that the bucket never kept versions. R2 has no versions and may refuse the question
  (403 `AccessDenied`) or not know it, so its key file must lead to `r2.cloudflarestorage.com`. The check assumes that
  nobody else writes below the prefix meanwhile, which is a random UUID that nobody else knows. Everything printed
  goes through one filter, and a provider's own message is never printed. Two spellings of one name must be one object
  on R2 and two elsewhere, which is how a change of that behaviour would show. A request without an answer is counted
  apart from a failed check, because it may be the provider's trouble alone. The time limit of a whole check is a
  failure, since the app itself may hang, and so is a clean-up without an answer, since something may be left.

## Time

[`ToMoment`](server/entity/moment.entity.ts) is the only place a date becomes text, in the zone the entrypoint reads
from `TZ`, or else the machine's. Clients show the label and sort by the epoch. It caches one `Intl.DateTimeFormat` per
zone id, bounded because fixed offsets could name unbounded zones, and keeps the adjusted-UTC fallback of
`DateTime.format` for runtimes that reject offset zones. A window formats its rows through the synchronous
`FormatMoment` because the zone is known there; one Effect per row cost several times the formatting itself.

## Edge

Find3r Edge is the same window over another service. Both answer the one contract over stdio, so whoever has the name
`find3r-service` beside the window can be exchanged. The service of Edge is Blood 0.0.22 and C. It holds no JavaScript
runtime and starts no other program, on macOS, Linux and Windows.

**Mirror `main` into `edge` by merge commit.** After a change lands on `main`, include it in the next sync pull request
to `edge`, even if it changes only tests or documentation. Squashing or cherry-picking loses the ancestry that
`git log origin/edge..origin/main` checks. If more changes land during review, bring those over in the next merge.
Keep the differences below, update the Blood service when a desktop call changes and compare both helpers in
[`twin.scenario.bun.ts`](cmd/twin.scenario.bun.ts). When `package.json` changes version, match it in `APP_VERSION` and
start a new `-edge.1` series in [`edge.yml`](.github/workflows/edge.yml). If both branches added the same changeset
independently, Git can leave a copy on Edge after `main` has added the note to its changelog. Check that entry in review
and remove that duplicate so the next version trial does not count it twice. Keep changesets specific to Edge.

```text
window (Rust) ── stdio frames ──> find3r-service: controller -> usecase -> repository, mapper -> adapter -> native C
```

[`main.blood`](edge/service/src/main.blood) builds the layers in the order of `app/desktop/main.bun.ts`: directory, lock,
key, jobs, then the first frame. Each layer has a file named as its TypeScript one, and a second layer in memory for tests.

Below the adapters, in [`edge/service/native`](edge/service/native):

- **HTTP is libcurl** behind `http.c`: the system's on macOS, `libcurl.so.4` found while running on Linux, because Debian
  tags its symbols and others do not, and a static one over Schannel on Windows. So TLS and its roots are the system's and
  get its updates. It follows no redirect, decodes nothing, and sends paths and headers byte for byte. One driver owns all
  connections. The end of a request does not wait for its lookup of a name (`CURLOPT_QUICK_EXIT`, from libcurl 7.87), or one
  slow lookup would hold up all the others. A request that changes something always gets a new connection, because curl repeats a request by itself
  when a used one died without an answer. A refused certificate is tried once more with `NODE_EXTRA_CA_CERTS` or
  `SSL_CERT_FILE` when one is set; nothing was sent by then.
- **SQLite, TF-PSA-Crypto and utf8proc** are fetched by [`native.bun.ts`](cmd/native.bun.ts), which refuses bytes other than
  those of `lock.json`, and built by [`native.sh`](deploy/native.sh) into one archive. Blood could build them, but would do
  it for every test program.
- **Letters**: `case.h` is written by `bun cmd/case.bun.ts` from the tables of the pinned Bun. Two names that differ on one
  side only could fall on one file. The tests compare the sum over every letter.
- **Files** go through `os_posix.c` and `os_windows.c`. A failure has the name that Node gives it. On Windows the zone
  that `TZ` names comes from the system's ICU.
- **The C runtime of Windows** is linked in, as in the window. Blood would link it as a DLL that not every Windows has, and
  refuses the flags to change that, so it calls clang through [`cc_windows.c`](edge/service/native/cc_windows.c).

What a job promises holds here as well: the intent is on disk before a request leaves, a request that was sent is not taken
back, and an answer that never came is `Unanswered` and keeps its object reserved for an hour. A request that is cancelled
gets 2 seconds to answer. What answers later is not heard. A resume finds out by looking.

**Requests** are taken in order. 64 are worked on at once, each with a scope of its own, because cancelling a task of Blood
cancels its whole scope. Saves of the desk, of remotes, of one arrangement and the commands of one job each keep their
order. A `Signal` only says that something may have happened; whoever wakes up looks at the state itself. When the window
goes, what has an end may still end for half a second, so its last save is kept; then all is cancelled, and after 8 seconds
the service ends with 130.

Data lies in `~/.config/find3r-edge` with a key of its own. An alpha compiler must not touch the credentials of the main
line. Files have the same form on both sides, and either program can read a directory of the other. An Edge window
uses only the signed Edge announcement. The Blood helper keeps the legacy update calls disabled. A channel-specific
key and first-parent sequence let two Edge releases share a version without inviting a downgrade to the older one.
On Linux, the manual installer and the running updater share the same file lock. Both refuse to replace files while
there is a recovery journal or backup. A pending restart must never lose its rollback copy to a simultaneous removal.

### Where Edge differs from the main line on purpose

- `UploadStart`, `UploadDescribe`, `UploadFinish`, `UploadAbort` and `RemoteProbe` are unknown to it. Only a browser asks them.
- Remotes are ordered as names of files are. The main line asks the ICU of its runtime, and there are three of them.
- A host name must be ASCII, and a directory from before 0.4 is refused with advice. No Keychain and no other store of
  passwords is ever asked.
- Of a multipart upload whose first request was given up, the id is lost, so it cannot be aborted. A provider's own rule
  for unfinished uploads removes it.
- The words for a mistake in the program, which only a log shows, are other ones.
- A mistake that Blood itself catches, such as an index beyond the end, ends the service at once and runs nothing after it,
  so no report tells of it. The main line reports each defect and goes on. A mistake that our own code finds (`Die`) is
  reported, without a place. All else about [reports](#reports) is the same, and its envelopes say `host: edge`.
- On Linux, Quick Look shows the facts of a PDF, a sound or a video and Open in App. Readers for these come with macOS and
  Windows, but nothing comes with every Linux, and we ship none: a PDF engine alone is larger than all of Edge. The gap is
  declared in [`feature.config.ts`](shared/config/feature.config.ts), so any other difference still fails.

### Performance choices mirrored from the main line

The Blood service applies the same performance ideas as the TypeScript server. Plain canonical wire keys take a single
allocation-free pass in [`key_entity.blood`](edge/service/src/entity/key_entity.blood), so listing decode and key checks
skip decoding and re-encoding common ASCII keys. Cache entries keep exact per-kind byte totals in memory beside SQLite:
a write checks its room in constant time, trims only its own kind, and removes the least recently used prefix in one
bulk statement ([`cache_adapter.blood`](edge/service/src/adapter/cache_adapter.blood)). Copies waiting to be written are
bounded by encoded bytes (`COPY_WAITING_BYTE`) as well as count, keeping the newest and bounding bursts in
[`cache_repository.blood`](edge/service/src/repository/cache_repository.blood). A running job coalesces listing
invalidations until quiet or at most every 30 seconds and forces all changed locations at the end
([`work_usecase.blood`](edge/service/src/usecase/work_usecase.blood)). The S3 adapter owns one bounded retry policy
(at most two attempts, 45 second shared read budget, clear-refusal-only part retries), and the outer step layer no
longer multiplies it ([`s3_adapter.blood`](edge/service/src/adapter/s3_adapter.blood), [`step_usecase.blood`](edge/service/src/usecase/step_usecase.blood)).
Plan journals are appended in synced 10,000-line batches. The shared window and web code gains the main line's cache,
frame, date, pane and startup improvements through the merge.

### How Edge is judged

The main line is the measure. [`edge.bun.ts`](cmd/edge.bun.ts) `check` takes what a person unpacks, on each system:

1. The package holds its files and nothing else, no mark of a JavaScript runtime and the notices of what is inside.
2. [`twin.bun.test.ts`](cmd/twin.bun.test.ts) asks the service and the helper of this commit the same questions beside each
   other, each over a strict S3 server of its own. Answers, objects afterwards and the requests that arrived must be equal.
3. [`loss.bun.test.ts`](cmd/loss.bun.test.ts) plays a move, a move between servers, a rename and a copy once for every
   request in them and for every fault there: the request is lost, only its answer is lost, it fails, it comes late, it says
   nonsense, the service is killed. Then it resumes. Every file must still be somewhere, whole.
4. [`disk.bun.test.ts`](cmd/disk.bun.test.ts) lets each program go on with a directory of the other, with a job in the middle.
5. [`crowd.bun.test.ts`](cmd/crowd.bun.test.ts) asks hundreds of things at once, takes some back and leaves early.
6. [`report.bun.test.ts`](cmd/report.bun.test.ts) holds it to the list of what the main line does when it reports, and
   [`count.bun.test.ts`](cmd/count.bun.test.ts) plays every question of the twin again on both with reports on: they must
   count and time the same things. Both need a service that can be told whom to report to, which is
   [`stage.blood`](edge/service/src/stage.blood), a second program from the same sources that is never packed. The packed one
   is searched for the address: a release must have it, and no other build may.

`blood test` runs the suites of the layers and the questions of [`corpus.ts`](cmd/corpus.ts), which the code of the main line
answered. `corpus.test.ts` fails when that code would answer otherwise today: write them again and make Blood follow.
`LARGE_SERVICE=<service> bash deploy/large.sh` tries files of many gigabytes against real servers.

`edge.yml` builds all three systems and publishes one prerelease, or none. It asks for the [Mac signing job](#releases)
at the exact `edge` commit. [edge-mac.sh](deploy/edge-mac.sh) sets the Edge icon and identifiers before signing.
The ZIP and `Find3rEdgeVersion` carry the Edge label. Both standard bundle version fields keep the numeric version
the helper returns. Only a verified `edge-mac` joins the Windows and Linux archives.

The Linux package is built on the oldest Ubuntu
there is, because it runs only where the C library is as new as where it was built. It is opened on a newer one: the Vulkan
of 22.04 that draws without a graphics card sends pictures of a wrong depth, which the X server refuses.

The [Linux launch check](deploy/edge-look.sh) waits for Xvfb to announce a ready display before starting GPUI.
Starting the window as soon as the Xvfb process exists can fail the first X11 connection.

Under X11, GPUI 0.2.2 starts to draw when it reads that its window is on the screen. It often reads that together with an
answer it waits for and then does not look again until the next event, so the window stayed black until the mouse moved.
`native::wake` sends the window an `Expose` over a connection of its own.

### What was turned down

- Another HTTP client for each system: three clients to prove instead of one.
- A curl of our own with OpenSSL everywhere: we would owe every user its security updates and roots.
- The TLS and the ciphers of Blood's own library: nobody has audited them.
- Moving one call after another with the helper behind it, as the first Edge did: two owners of one database, and nobody
  could say that the Blood part works alone.
- `.deb`, Flatpak and AppImage: each wants tools and a home of its own. An archive works everywhere.

## Toolchain

Versions are exact because the RPC, UI and crypto modules of Effect are marked unstable. `unstableApiUsage` is off in
`tsconfig.json` for the same reason: the pin is the protection. Raise all Effect packages together, then run
`bun run frame` and read the diff.

## Releases

[`release.ts`](cmd/release.ts) decides release actions against a repository in memory, [`ci.ts`](cmd/ci.ts) decides
import-derived slow-job scopes, shard balance, version-change validation and Istanbul coverage verification,
[`git.bun.ts`](cmd/git.bun.ts) provides shared Git and isolated Changesets helpers, and
[`release.bun.ts`](cmd/release.bun.ts) and [`ci.bun.ts`](cmd/ci.bun.ts) speak to Git, GitHub and Vitest. The workflows
only call them and the scripts in `deploy/`.

- **A release and its update announcement have separate gates.** [desktop-build.sh](deploy/desktop-build.sh)
  records the checked-out commit, first-parent count, channel and packaged version in the window after any version
  trial. A later workflow SHA can name a different commit. [check-desktop.sh](deploy/check-desktop.sh) checks that
  identity on the build machine. [announce.yml](.github/workflows/announce.yml) runs only after publication on the
  matching protected branch. It compares tag, name, length and digest against this run's final archives, public
  assets and `SHA256SUMS`. Candidates, signing receipts and screenshots never enter the feed.
  Each caller must explicitly pass `DESKTOP_SIGNING_KEY` by name to the announcement job. Without that mapping
  GitHub supplies an empty value even when the environment holds the key. Require the name in `workflow_call`
  and expose the value from `desktop-main` or `desktop-edge` only to the signing step. Inheriting all secrets
  would grant unrelated access. [The workflow test](cmd/desktop.test.ts) checks this boundary. [DesktopFeed](cmd/desktop.ts)
  signs the exact UTF-8 payload with Ed25519 and checks the matching public key. The publisher updates one document
  in an isolated index on `desktop-updates`, preserving the other channel. It never force-pushes or moves a channel
  backward. An identical retry is a no-op. A failed announcement leaves the previous signed offer usable.
- **Version commits reach `main` through a version pull request.** `main` enforces the merge queue (`GH013` refuses
  direct pushes), and we keep that rule without any bypass. Pending changesets on `main` push `release/version` with
  `--force-with-lease` and look up this repository's pull request via the REST endpoint
  `pulls?state=open&base=main&head=owner:release/version` (never matching a fork), closing obsolete open version pull
  requests when no changesets remain (`OpenVersion` and `CloseObsolete` in [`release.ts`](cmd/release.ts)).
- **The Docker image runs the compiled server, not Bun on a script.** [`deploy/Dockerfile`](deploy/Dockerfile) builds
  `app/api/main.bun.ts` in the Alpine Bun stage with `--compile --aot --minify --keep-names` and no runtime autoload of
  `.env` or `bunfig.toml`, copies the musl binary with `web/` beside it and only the C++ runtime libraries into an Alpine
  runtime with the `bun` user and `/data` volume, and starts the binary directly. `bun run smoke` exercises the image.
- **One exact definition of a pure version commit.** A commit introducing a new version is pure if and only if running
  `changeset version` on its first parent — inside an isolated scratch worktree outside the checkout with that parent's
  own frozen dependencies and CLI — produces the exact Git tree hash of that commit. Any `package.json` version edit in
  a pull request or merge group (including a version decrease) that is not an exact generated increase fails `plan` in
  [`ci.bun.ts`](cmd/ci.bun.ts), and [`release.bun.ts`](cmd/release.bun.ts) enforces purity again on unpublished versions
  on `main` (skipping replay for already-published versions) because `Gate` is optional today. `changeset version`
  lists notes of one kind in the order it read their files, which differs between machines, and that made the plan
  refuse v0.2.0 at random. So every step runs it through `Version` in [`git.bun.ts`](cmd/git.bun.ts), which sorts the
  notes of the new version (`SortNote`); older versions keep their published order. Enforced by
  [`release.test.ts`](cmd/release.test.ts) and [`ci.test.ts`](cmd/ci.test.ts).
- **Edge inherits the version it merged.** For a pull request to `edge`, `plan` checks the version at the merge base of
  `HEAD` and `origin/main`. Copying a newer version number without its history fails. If Edge already has the history
  but still shows the older number, a pull request can correct it. Later commits on `main` trigger a warning even if
  the version stayed the same. The next sync brings them in.
  [`edge.test.ts`](cmd/edge.test.ts) checks the service version and archive label against `package.json`.
- **Skipped versions never lose their notes.** Both the GitHub release notes (`NOTES.md`) and the version pull request's
  body (`NoteOf` in [`release.ts`](cmd/release.ts)) include every `CHANGELOG.md` section above the newest published
  version strictly lower than the target version, so automatically or manually skipped versions roll into the next
  release while normal consecutive releases stay single-section. Enforced by [`release.test.ts`](cmd/release.test.ts).
- **Nothing is public before every check and archive passes, from an introducing commit on `origin/main`.** Every job in
  [`release.yml`](.github/workflows/release.yml) runs only on `refs/heads/main`, and both `Plan` (before building) and
  `Publish` (before tagging) verify that the target commit lies on `origin/main`'s first-parent history. For an
  unpublished version on `main`, `FindIntroducing` walks `main`'s first-parent history until the version changes to find
  commit `A`. If `A` is pure, `release.yml` builds, tests, collects and tags `A` directly on `main` via
  [`build.yml`](.github/workflows/build.yml) before opening any follow-up version PR from current `main`. If `A` is
  impure, it is never published; when pending changesets wait on `main`, `release.yml` automatically advances to open
  the next version PR. `skip_unpublished=true` on `workflow_dispatch` is reserved for a pure commit `A` whose build is
  broken. Cargo, Rustup and Docker caches are saved on `refs/heads/main` only. Enforced by
  [`release.test.ts`](cmd/release.test.ts) and [`build.yml`](.github/workflows/build.yml).
- **A second try looks before each step.** A tag was pushed by an earlier try when it points to the introducing commit
  `A` on `main` and its `package.json` holds the planned version. Any other tag with that name is an error. Enforced by
  [`release.test.ts`](cmd/release.test.ts).
- **Main may move between runs.** Opening, updating or closing `release/version` rechecks that `main` has not moved
  before acting, so rerunning an older run never clobbers newer changesets. Once a version commit is merged on `main`,
  tagging it does not move `main` and still succeeds even if newer commits landed behind it. Up to 100 release runs
  wait in line (`queue: max`) instead of cancelling each other. Enforced by [`release.test.ts`](cmd/release.test.ts)
  and [`release.yml`](.github/workflows/release.yml).
- **An older version recovered late is not marked as the latest**, because the download link follows that mark.
- **CI always runs lint, format and typecheck, and gates slow jobs behind one `Gate`.** [`PlanScope`](cmd/ci.ts)
  derives `smoke`, `server`, `mac` and `windows` dependencies from real imports (`BuildImportGraph`, retaining deleted roots) and
  skips provably unaffected slow jobs only when `.github/workflows/ci.yml` has a completed successful run for the
  event's base SHA (`actions: read`). Changesets, `.changeset/config.json` and `CHANGELOG.md` trigger a fast versioning
  and notes trial in `plan` (`NeedsVersionTrial`) without forcing a Mac build; when release inputs (`IsReleaseInput`)
  change and a version bump is pending, `trial_version=true` tells the `server`, `mac`, `windows` and `collect` jobs in
  [`build.yml`](.github/workflows/build.yml) to run `changeset version` before packing so real archives and notes are
  built and verified for the generated version. Unit tests take their file list from `vitest list --filesOnly`,
  balance across 3 shards by recorded duration, merge Vitest blob reports with `vitest run --merge-reports --coverage`
  using [`vitest.config.ts`](vitest.config.ts) thresholds, and verify exact shard union and non-empty Istanbul coverage
  totals. `Gate` validates every plan output and allows a skipped `build` only when zero slow jobs were requested. Only
  `publish` and `version` in `release.yml` hold write permissions, and neither builds anything. Enforced by
  [`ci.test.ts`](cmd/ci.test.ts).
- **Shallow clones never run `changeset version`.** It deepens a shallow clone until it finds the commit that added a
  changeset. When the base branch moves, GitHub makes a new merge commit for the pull request, and no ref leads to the
  old one: a job that runs on it then fetches for ever, and holds the Mac. So a job in `build.yml` that calls it checks
  out with `fetch-depth: 0`, and the step ends after 5 minutes. Enforced by [`ci.test.ts`](cmd/ci.test.ts).
- **The Mac job runs on our own Mac, except for forks.** GitHub cancels a Mac job that gets no runner within 15 minutes,
  which failed about four in ten of them in December 2026. The repository variable `FIND3R_MAC_RUNNER` names our runner:
  one new virtual machine for each job, with internet access only. A pull request from a fork uses `macos-15`, because
  anybody can open one. That line alone is no protection, since a fork can edit the workflow: every workflow of an
  outside contributor also waits for approval, and our runner starts no machine while a fork's job asks for it. Without
  the variable every job uses `macos-15`. The Cargo cache key holds the Xcode version, because the two Macs differ.
  Enforced by [`ci.test.ts`](cmd/ci.test.ts).
- **A Mac release needs Apple's ticket.** The build makes an ad hoc `mac-candidate`. Only a pull request or merge group
  may take that ZIP directly for a collection trial. On `main`, [release.yml](.github/workflows/release.yml) requests
  signing of the same introducing commit it builds. [notarize.yml](.github/workflows/notarize.yml) uses the triggering
  branch's tools so a fix reaches a pending release. Check the target's ancestry, version and helper request before
  signing. The Mac jobs have read access, no build cache and no dependency installation. The `mac-release`
  environment accepts just `main` and `edge`. [Each workflow call must pass the four secret names](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)
  or the values are empty. Store them only in that environment. Only the signing and ticket jobs select it.
  Only the signing step receives the certificate. Only notary commands receive the Apple account credentials.
- **Sign the helper first.** [notarize.sh](deploy/notarize.sh) checks the bundle, imports a single Developer ID Application
  identity into a temporary keychain, signs the helper and then the app with secure timestamps, and removes the keychain.
  Both use Hardened Runtime with no entitlement exceptions. Bun's `--aot` helper works without JIT. If that flag changes,
  repeat the packaged helper tests on a Mac before changing entitlements.
  Purpose strings explain access to a local S3 server, Desktop, Documents, Downloads, network drives and removable drives.
  They grant no access. Reporting still follows [Reports](#reports).
- **A timeout leaves the request with Apple.** Each release line serializes its runs. Before signing, [mac.ts](cmd/mac.ts)
  and [mac.bun.ts](cmd/mac.bun.ts) look for a signed ZIP and receipt by branch and full target commit. Only a push or
  dispatch of the right workflow in this repository may supply either. A pull request, expired artifact or ambiguous
  source stops recovery. Check the account before saving the immutable ZIP. Saving it commits the run to at most
  one upload. Save the returned UUID, artifact ID and SHA-256 before another Mac waits. If a reply is lost, only
  one exact name in Apple history can restore the ID. That name includes the commit and signed ZIP digest.
  A longer wait on the signing Mac would still lose the ZIP on timeout and keep the other line waiting.
- **An Apple ticket must cover both programs.** [staple-mac.sh](deploy/staple-mac.sh) checks the recorded UUID,
  `Accepted` status, submitted archive name and digest, and the two arm64 code directory hashes in Apple's log.
  The one pre-checkpoint submission for v0.8.1 lost its signed ZIP. Its recovery record pins the original push,
  attempt, candidate artifact, inner ZIP digest and Apple UUID. A new secure timestamp changes the ZIP bytes.
  For that ID alone, require both code hashes from the original ticket after signing the original candidate again.
  Never submit a replacement on this path. Enforced by [mac.test.ts](cmd/mac.test.ts) and [ci.test.ts](cmd/ci.test.ts).
- **Only the final ZIP goes into the checksum.** The ticket job attaches the matching ticket and repacks the app. A fresh
  Mac without credentials unpacks `mac-stapled`, checks the team, signatures, ticket and Gatekeeper assessment, and asks the
  helper for its version with reporting disabled. The helper can start even if the installer cannot. Run the app's
  own installer check and require the copied window to identify the exact target commit, first-parent position,
  version, platform and channel. [Mac release tests](cmd/mac.test.ts) enforce refusal before promotion.
  Only then may it upload `archive-mac` or `edge-mac`. A missing
  identity, a timeout or a failed check stops publication. An unsigned fallback would defeat that guarantee.
- **The Mac window names SDK 15.5, whatever Xcode built it.** macOS draws a window by the SDK its app names. Built with
  Xcode 27, GPUI's sidebar lost its blur and showed the desktop sharply. [`deploy/gpui.sh`](deploy/gpui.sh) sets the
  number before signing. Remove it once GPUI's blur works with the newer SDK. Enforced by
  [`deploy/check-mac.sh`](deploy/check-mac.sh).
- `package.json` holds the only version. `Info.plist`, both Windows programs and `AppStatus` read it, and `deploy/check-mac.sh`
  and [`windows.ts`](cmd/windows.ts) compare them. The Rust crate stays at 0.0.0 because nothing shows it.
- **The Windows app is built by a program, not by a shell script**, because Windows need not have bash.
  [`windows.ts`](cmd/windows.ts) holds what makes a package right and [`windows.bun.ts`](cmd/windows.bun.ts) builds, packs
  and opens it. The window's icon and version come from the crate's own `build.rs`, the helper's from Bun. The C runtime is
  linked in ([`.cargo/config.toml`](.cargo/config.toml)), because not every Windows has it. The check unpacks the zip into
  a folder with a space and Thai letters, and wants exactly four files, the right version, no console, no import of the C
  runtime, an answer from the helper, and a download by it ([`helper.bun.test.ts`](cmd/helper.bun.test.ts)). Enforced by [`windows.test.ts`](cmd/windows.test.ts) and `pack:windows`.
- **One picture of the unpacked Windows app is required.** `smoke:windows` starts it with the real helper, asks the window
  to draw itself ([`window.ps1`](deploy/window.ps1)), refuses a blank picture, and closes it. The app must end with 0 and
  take its helper with it. The helper's lock in the data folder proves that the window really started it, since a window
  that shows an error is not blank either.
- **An installed app really updates itself there.** What Windows does with a folder in use is its own, so no test on another
  system can stand for it. Measured there: a program that runs lets its folder be moved and not be removed, and one that
  was opened with a double click works in that folder, which then cannot even be moved. [`update:windows`](cmd/windows-update.bun.ts) lets the window restart into a package that
  lies where the download would be. It checks what is left when another Find3r holds the folder for longer than the
  installer tries, when it lets go in time, when it only runs from there, and when the new helper does not start. Once the
  new app has opened, a backup that cannot be removed is no failure. The next update removes it first; until this was so,
  it refused every later one. These apps have the Cargo feature
  `trial`, which trusts a key made for that run. It cannot be built for the main channel, and
  [`ci.test.ts`](cmd/ci.test.ts) lets nothing else use a feature. `edge.yml` plays the same with the Blood service, as `bun cmd/windows-update.bun.ts edge`.
- **More pictures are for a person to look at.** `scene:windows` opens the unpacked app with `find3r-fake`, walks through
  `Scene` in [`windows.ts`](cmd/windows.ts) and takes a picture after each step.
  `HealthyScene` comes first and makes `readme.png`: it has no frame and no warning, because the fake then runs under a name
  that ends in `.healthy`. Copy it from the artifact to `docs/screenshot/windows.png` when the window looks different. The keys are real, because GPUI asks the
  keyboard whether Ctrl is held, and a posted message does not say so. Real keys go to whatever is in front, so a picture
  that is blank or did not change is a warning. Only an app that ends by itself or a script that breaks fails the job. Dragging
  from Explorer, the system's file dialog and Snap are not in it, because other programs own them.
  [`column.rs`](app/desktop/gpui/tests/column.rs) and [`host.rs`](app/desktop/gpui/tests/host.rs) check our side.
- **[`deploy/icon.png`](deploy/icon.png) is the one picture for every icon.** The Mac app takes it as it is, because macOS
  wants the margin and the shadow. Windows and browsers want neither, so `bun run icon` cuts the body out: from the first
  to the last opaque row and column, without the shadow beside the round corners. The soft edge of the body has the shadow
  mixed in, which shows as a dark line on a light background, so it takes its colour from the opaque pixels it touches and
  keeps only how much of the body is there. Dropping that edge instead would leave steps in the 256 px picture.
  `deploy/icon.ico` and `app/web/icon-*.png` are tracked, because only a Mac draws them, while the page is built in Docker.
  `bun run icon` writes the digest of the source and of each file it drew into [`icon.ts`](cmd/icon.ts), and a test on any
  machine compares them all, so neither a new source nor a changed file goes unnoticed. There is no
  `apple-touch-icon`: iOS paints black what is transparent, so it needs a full square, which nobody has drawn. Enforced by
  [`icon.test.ts`](cmd/icon.test.ts).
- **One run of the Windows job tells everything.** Few of us have a Windows machine, so a job that stops at its first
  failure costs a round for each fault. In [`build.yml`](.github/workflows/build.yml) every check runs whatever failed before
  it, unless it needs what a failed step makes: `pack:windows` needs the build. No step is excused, so the job still fails.
  `windows-picture` always holds the pictures, a log of each check, and `step.json` with how each one ended. Enforced by
  [`ci.test.ts`](cmd/ci.test.ts).
- **[`cache.yml`](.github/workflows/cache.yml) fills the Cargo cache of the Windows job.** Branches read only what `main`
  saved, and `main` otherwise runs that job in a release alone, after the version pull request has already built without a
  cache. So it runs there when `Cargo.lock` or `.cargo/config.toml` changes, and by hand after a new Rust version. Nothing
  waits for it. Enforced by [`ci.test.ts`](cmd/ci.test.ts).
- **[`deploy/release.json`](deploy/release.json) is the one switch for the Windows archive, and it is on.** A release and a
  version pull request run the Windows job, and `collect` refuses to go on without `Find3r-<version>-windows-x64.zip`. When
  `windows` is false, neither builds nor waits for Windows, and `collect` refuses the archive. Every other pull request
  that can change the Windows app runs the job either way. The switch is a file, because `release.bun.ts` must read it from
  the commit it releases: a version that is published late is judged by its own files. The README's download table follows
  it. Enforced by [`release.test.ts`](cmd/release.test.ts) and [`ci.test.ts`](cmd/ci.test.ts).
- **When the Windows job breaks a release,** run its failed jobs again first, because a runner can fail by itself. If the
  fault is real and cannot wait for its repair, turn the switch off in a pull request: set `windows` to false, take the
  file out of the README's table and write "Not in a release yet" in its section. That pull request still runs the Windows
  job, so its `Gate` stays red for the fault you already know. Check that nothing else is red before you merge it. What
  follows depends on where the version is:
  - Still in its pull request: nothing more. The next release run makes that pull request again, without Windows.
  - Already on `main`: its commit still has the switch on, so turning it off later changes nothing for it. Add a changeset
    to the pull request, then start `release.yml` by hand with `skip_unpublished=true`. The next version takes over the
    notes of the skipped one.
  Once Windows is repaired, undo these edits in a pull request to turn it on again.
- **Every download names what is inside it.** [`notice.ts`](cmd/notice.ts) collects the texts at build time from the real
  bundle and from the crates linked for that system, and the build fails for a package without a text or with a licence
  that is not on its list. Only a licence file at the top of the package counts, since deeper ones and third-party
  notices speak for copied code, and only a complete text that names its holder first: `notice.ts` holds the SHA-256
  of the words of each wording that somebody read. When a new wording fails the build, read it against the standard
  text before adding it. A choice (`OR`) needs one allowed side, a sum (`AND`) all of them. An exception (`WITH`)
  needs a decision. `cargo-about` was not chosen: it is one more binary on every Mac, and it does not read the npm
  side.
- [`deploy/notice/`](deploy/notice) holds what no package brings along: texts for crates published without one, and one
  file for each Bun version. For a new Bun, copy the file under the new version, replace `LICENSE.md` with that of its
  commit, add the texts of new libraries, and set the commits of WebKit and TinyCC from Bun's `scripts/build/deps`. Then
  read it and put its version and SHA-256 into `BunNotice` in `notice.ts`. The build fails for any other file. Both
  libraries are LGPL and linked statically, so the file must name them, carry the licence, and say where their source
  is and how to put a changed copy into Find3r.
- The repository uses SHA-256 object names. `actions/checkout` handles them from 6.0.3 on; no other action used here
  touches Git.
