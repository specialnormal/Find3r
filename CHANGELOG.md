# @homelab/find3r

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
