# @homelab/find3r

## 0.12.3

### Patch Changes

- 03331ca: Speed up Effect S3 signing, streaming, disk I/O, and large multipart transfers (cached SigV4 signing keys, single-loop body reader, zero-copy Gather, scoped part-buffer pooling, 16 MiB disk reads, pooled 2 MiB buffered writes, and 4-way parallel multipart uploads and ranged downloads).

## 0.12.2

### Patch Changes

- 61dfd46: The Docker image now runs a compiled AOT server binary on a minimal Alpine runtime, and first start skips disk work that is not needed until it is used.
- 8817cf6: One bounded retry policy for S3 reads, parts and writes replaces nested retries that multiplied attempts and timeouts.
- 9085c0a: Bound the cache write queue by the weight of the copies that wait, not only by task count. Bursts of large folders or previews now drop the oldest waiting copies instead of holding gigabytes in memory, while the newest copy of an address and the one being written are always kept.
- 936db5e: A running job no longer reloads every watched listing every second. Changed folders refresh after a quiet period or a bounded wait, and always at job end, while manual refreshes stay immediate. Listing reloads coalesce repeated changes and skip rewriting a cache copy whose rows did not change.
- 95874a1: Encode and decode hot listing RPC frames (`ListingWindow`, `ListingCheck`, `Row`, `Selection` and their request payloads) through a canonical JSON fast path with the original schemas as the fallback for errors and unusual shapes, keeping wire bytes identical while speeding up listing window frame codecs by an order of magnitude.
- a2ace29: Date labels in listings now reuse one cached formatter per time zone, so scrolling is faster on slow devices.
- a2b0ec2: Encode and decode job journal lines with a fast native JSON path and Schema fallback, making plan creation and recovery much faster without changing the journal format, ASCII escaping, or damage handling.
- aaecfb3: Decode S3 XML listings and canonical object keys in one pass, including a fast path for compact listings, so large buckets list more than ten times faster without changing key identity or error handling.
- c0b705c: Index stale pane rows per held page array so scrolling, selection and resizing while old windows remain on screen no longer scan every newer page for each visible old row. The index is built lazily only when a stale row is drawn, stays bounded by the kept windows, and preserves the existing newest-page and lower-page tie-break behavior.
- d93ced4: Starting the web app and signing in no longer waits for an Argon2id hash of the configured password; the in-memory password check uses a constant-time SHA-256 digest.
- e10a0c2: Cache writes no longer scan every stored entry to check the cache size, so a large cache stays fast. Trimming an over-limit cache now removes its oldest entries in one batch instead of one at a time.

## 0.12.1

### Patch Changes

- 3ea45e0: Settings show switches instead of checkboxes.

## 0.12.0

### Minor Changes

- 645897d: Reports to the developer can now contain transfer totals: how many files and bytes were uploaded and downloaded, and how many requests were sent to storage to list or look up something. Find3r shows its notice about reports again first, and a no stays a no.

## 0.11.1

### Patch Changes

- 3f8fa30: Find3r no longer loses the count of a day when it closes while it is saving that.

## 0.11.0

### Minor Changes

- 8c8448c: Keep error reports and usage counts that could not be sent, and send them with the next start. Also measure how long Find3r takes to start, to open a folder and to finish a job. Whoever agreed to reports before sees the notice once more, and no time is taken until then. Turning reports off throws away everything that waits.
- e7a4b46: Send waiting error reports and usage counts for a moment after the desktop app has closed, for up to three seconds. An app that you open again meanwhile waits for that instead of saying that its folder is in use.

### Patch Changes

- 923246d: Keep a downloaded update when Find3r's helper dies just as the updated app opens, so that it is not downloaded again.
- 982de91: On Windows, an update that went through while another Find3r window was open no longer makes every later update fail.

## 0.10.0

### Minor Changes

- 2916981: Get Help in the Help menu, in Settings and beside the message when Find3r cannot start opens a page with answers and how to reach us.

## 0.9.2

### Patch Changes

- c9ee47f: Mac users on 0.9.0 or 0.9.1 need to install this release by hand once. Finish transfers, quit Find3r and replace the whole app from the Mac ZIP. Keep your data folder. Future updates run the installer inside a complete signed app so macOS can verify it.

## 0.9.1

### Patch Changes

- 4e1f509: Allow a desktop update to restart after the helper rejects a request, once other writes finish.
- c62bfdf: Publish signed update notices so installed desktop apps can find new releases.

## 0.9.0

### Minor Changes

- 9665b4b: Desktop apps can download verified updates in the background and ask before restarting. The web app offers a reload after a server update.

### Patch Changes

- dad8260: Mac releases can resume Apple's notarization after a timeout using the original signed ZIP and submission ID.

## 0.8.1

### Patch Changes

- 4fffc0d: Sign and notarize the Mac download with Apple. Explain why a transfer may need access to a local server, a folder or a drive.

## 0.8.0

### Minor Changes

- 7e98229: Reports about bugs, if you allow them, now also cover a crash of the desktop window and errors of the web page. As before, they hold the kind of error and the places in Find3r's own code, and never its message.

## 0.7.0

### Minor Changes

- 122983d: Send error reports and usage counts to the developer, after saying so and never with a name, an address or a key. Turn it off in the notice, in Settings or with `FIND3R_REPORT=false`
- 1280083: Quick Look plays MP4 videos and M4A and MP3 sounds in the desktop app
- e2c11ce: Quick Look plays animated GIFs in the desktop app
- f177c9b: Quick Look shows PDFs in the desktop app

## 0.6.1

### Patch Changes

- c3e4cd5: Never delete, move or copy anything outside the chosen folder, even when a provider lists it there by mistake

## 0.6.0

### Minor Changes

- 7311b7d: Adding a remote is easier. The form asks only for what your provider needs, says where to find it, and understands what you paste, such as a Cloudflare account ID or an address with a bucket behind it. One button connects and saves. When the provider does not agree, Find3r says what to check and keeps what you typed.
- bb8af16: Find3r has Settings. They show the version, look for a newer one, and show how much the cache holds and clear it. If you agree, Find3r looks for a new version once a day and shows a link when there is one. It asks github.com only, and only after you said yes. `FIND3R_UPDATE_CHECK=false` turns this off.
- bb8af16: When a desktop app cannot start, it now says why and what to do: Find3r is already open, the key to your remotes is missing, a newer version has used your data, or the download was not unpacked.

### Patch Changes

- 59af49d: Adding Amazon S3 or Wasabi in the desktop app works with the address that the form fills in. In both apps that address now follows the region you type.
- ad733b4: The desktop app also warns about unencrypted connections to addresses that only begin like this computer's own.

## 0.5.0

### Minor Changes

- 6d762b7: The buckets of a remote show at once from the last look, and stay on screen when the provider cannot be reached.
- 8c5da0b: A folder you have opened before now shows its rows at once, also after a restart, while Find3r checks it for changes. The status bar says how old the rows are until then. You can open, preview and select right away; deleting, moving and downloading wait for the check. The rows are kept encrypted beside your remotes, and Find3r works the same when that file is deleted.
- An image or text you looked at before opens without loading it again, as long as it has not changed. Previews of up to 8 MB are kept, encrypted, in at most 256 MB.

## 0.4.0

### Minor Changes

- e4a252a: Find3r no longer uses the macOS Keychain or the Windows Credential Manager, so nothing asks for a password any more. Your remotes now live in one encrypted database in `~/.config/find3r`, the same place on every system, with the key beside it. The first start moves everything there; on a Mac with saved remotes, macOS asks for the old key one last time. An older version does not open after that. `FIND3R_DATA_DIR` still names another folder. The Mac and Windows apps no longer warn about the place of the key.

## 0.3.1

### Patch Changes

- 6cb6759: Find3r has a new icon.

## 0.3.0

### Minor Changes

- 4cd02eb: On Windows, a download changes names that a Windows disk cannot hold, such as `10:00:00.log` or `CON`, and says so before it starts. Uploads and downloads work with Windows drives and network shares.
- 872bb69: On Windows, Find3r keeps its data in `%LOCALAPPDATA%\Find3r` and the key to your credentials in the Windows Credential Manager, on this computer only.
- 925cf48: On Windows, other accounts on the PC cannot open the files that Find3r keeps for itself. Files for Open in App carry the mark that they came from the internet, so Office opens them in Protected View. Replacing a file waits a moment when another program, such as a virus scanner, has it open.
- 98b367a: Find3r now runs on Windows 10 and 11. Download `Find3r-<version>-windows-x64.zip`, unpack everything and open `Find3r.exe`. It has the window buttons of Windows, a menu button for what the Mac app has in its menu bar, and the keys of Explorer beside those of Finder. The README says what Windows asks the first time.

### Patch Changes

- 2986421: When the desktop app's helper cannot start, it writes the reason to stderr. Before, the reason went where the window expects its data and was lost.
- 2a0ba4b: The log now also warns when `master.key` is a link to a file that other users can read.

## 0.2.0

### Minor Changes

- a9386a9: Look at a folder the way Finder does, in both apps. The Mac app gains columns that drill down and Gallery, and both can group by name, kind, date or size and sort in either direction. Gallery shows small images and texts by itself and never loads more than it shows. View Options, the menus and the shortcuts are the same everywhere, and each app remembers its look. On the Mac you can now drag rows, search below a folder and see what a job left out. A check plays every feature in both apps, so neither falls behind.

### Patch Changes

- f1ce4d1: Open in App never loses your work. Every time you use it, the other app gets a fresh read-only copy, and if it changes that copy all the same, Find3r keeps it in its `kept` folder instead of deleting it when it quits, also after a crash. Find3r says so instead of downloading when that would leave less than 1 GB free on your disk. Other users of your Mac can read neither these copies nor anything else in Find3r's data folder.
- bc14e79: Previews, Open in App and browser downloads work for objects whose provider gives them a weak ETag. A resumed download never joins two versions of such an object, and none is shown as the type of an earlier one.

## 0.1.1

### Patch Changes

- 8463f68: Keep files safe on Cloudflare R2 when names differ only in how an accent is stored. R2 takes such names for one object, so a rename or move between them could delete the only copy.
- 00e5eb5: Create a folder without racing a job for the same name, and keep a folder's marker when its copy lacks the metadata.
- 00e5eb5: Protect a file name for an hour when the provider never answered a change of it, also after a restart. A late answer could otherwise replace the only copy of another file. Find3r says which name and until when. Resuming a job asks before it takes an equal file for its own copy, and deletes a source only while its copy is still the one that was checked.
- 8463f68: Show metadata beyond ASCII from Amazon S3 and Cloudflare R2 as it was written, and keep it when copying or moving to another provider. Other providers' metadata is shown exactly as stored.
- 8463f68: Cancel a job within a few seconds even when the provider does not answer. Files and parts that arrive later show up in the listing or are cleaned up.
- 00e5eb5: Stop within ten seconds even when a provider does not answer.
- c6f57ec: Add two checks for people who run their own: files above 5 GB on Garage and Versity, and a real bucket at Amazon S3 or Cloudflare R2.
- 582cebe: Recognise on Amazon S3 that copies in parts are protected against a source that changes meanwhile. The check used a request that Amazon refuses for small files.
- c6f57ec: Include the licences of everything Find3r contains in every download and in the Docker image, as `THIRD-PARTY-NOTICES.txt`.
- 00da0ea: feat(icon): give the apps an icon of their own
- 6040790: Say why the server refused a part of an upload.

## 0.1.0

### Minor Changes

- 7684915: Add the engine: listings, planned and resumable jobs, browser uploads and downloads, folders and previews.
- 7684915: Freeze the Find3r contract: shared configuration, RPC group, service interfaces, memory layers and golden frames.
- 7684915: Show PDFs in Quick Look, use the machine's time zone, warn about every unguarded overwrite, reach buckets behind an IP address, list buckets by name, keep the Mac window's keyboard after a form closes, notice every helper's death, and check the page and the Mac app end to end.
- e6975eb: Download Find3r for Apple silicon Macs and for Linux from GitHub. Merging to main releases by itself when a changeset is waiting, and every pull request builds the same files first.
- 7684915: Add the S3 client: request signing, listings, transfers, multipart copies and guarded writes.
- 7684915: Add the web server's session, content and WebSocket controllers, both entrypoints, the Docker image, the Mac app bundle and the smoke test.
- 7684915: Add the encrypted state layer: master key, remotes, job journals, sessions, local disk and their usecases.
- 7684915: Add the web app: a Finder window for S3 with list, icon and column views, uploads and downloads, jobs, Quick Look and Get Info.

### Patch Changes

- 2ca2944: Publish Find3r under the MIT License, and include the license text in every download.
- 7684915: Close the gaps an independent review found: jobs are bound to the servers they were planned for, a refused write is never mistaken for a copy, Replace covers only the version the user saw, abandoned uploads end by themselves, and damaged job records never resume.
- 7684915: An answer to a conflict counts only for the question it was given to, in the browser, in the Mac app and for uploads, so a late or repeated Replace never overwrites a newer file. After Keep Both, a lost copy under the old name is no longer mistaken for one under the new name.
- 7684915: Close the gaps a second review found: a plan and a run each use one connection throughout, a move holds its copy while it deletes the source, an approved version means ETag, size and time, any lost line blocks a job record from resuming, and finishing an upload can no longer hang. Unfinished jobs recorded before this release count as damaged and can only be dismissed.
