# Find3r specification

**Spec ID:** `finder` **Status:** accepted (3-model brainstorm, 3 rounds, 9/10 each). **Database schema: none.**

One Effect 4.2.1 core (`server/usecase`) behind one `RpcGroup`. Docker serves it to an Effect UI web app over WebSocket. The macOS GPUI app embeds it as a compiled Bun helper over stdio. File bytes never travel in RPC. State is encrypted files.

![One core behind the web app and the Mac app](architecture.svg)

## Authority

| Authority | Owns |
|---|---|
| `shared/{config,dto}` | Constants, schemas, tagged errors, `FinderRpc` group. No runtime imports. |
| `client/{adapter,repository,usecase}` | RPC client, navigation, selection, keyboard, upload slicing. Never imports `server/`. |
| `app/web` | Effect UI (`effect/ui`, `ui/html`, `ui/kit`) rendering only. Static bundle, `BrowserHost.mount`, no SSR, no React. |
| `app/api/main.bun.ts` | Docker/Bun entrypoint: HTTP, WebSocket RPC, static assets, session. |
| `app/desktop/main.bun.ts` | Bun helper: same core, stdio RPC, native path operations. `desktop` may wire `server/`. |
| `app/desktop/gpui` | Rust window. Multiplexed stdio client. No S3 logic, no credentials at rest. |
| `server/controller/{http,rpc}` | Decode, session, map errors. Calls usecases only. |
| `server/usecase` | All business rules. |
| `server/repository` (+ `.mapper`) | Remote, object, job stores. No business rules. |
| `server/adapter` | SigV4, S3 REST, XML, vault, file, store, key, disk. `.bun.` for runtime, `.memory.` twins for tests. |

Flow: controller -> usecase -> repository (+ mapper) -> adapter. No `Port`; use `interface`.

## Remotes and secrets
- `DATA_DIR/find3r.db`, table `remote`: a versioned Schema document per row, sealed as a whole with AES-256-GCM (`effect/crypto`), AAD = id. The credential in it has a seal of its own, AAD = id + endpoint. One process per data dir (lock). An undecodable document appears as a broken remote; never skipped or overwritten.
- Fields: name, provider preset, endpoint, region, addressing (path | virtual-host), optional pinned buckets (keys that cannot ListBuckets).
- RPC accepts secrets on save/connect, never returns them (`hasSecret` only). Changing endpoint, region or addressing requires re-entering the secret. `Redacted` in memory. Credential validation errors are sanitized. Clear form state once saved or closed. Warn on plain HTTP off loopback. Block link-local/metadata endpoints.
- Master key order: `FIND3R_MASTER_KEY_FILE`, `FIND3R_MASTER_KEY`, else generate `DATA_DIR/master.key` (exclusive create, 0600, synced) ONLY when neither ciphertext nor a recorded key source exists. Record source + fingerprint in the table `vault`. Ciphertext with a missing/wrong key, or an explicitly configured invalid key: refuse to start; never regenerate or switch. Warning, README and status line name the source and say: "This key is stored beside the data it protects. Anyone who copies this volume can read the credentials."
- Desktop: the same, in `~/.config/find3r` on every system. The Keychain and the Credential Manager are only read, once, to move the key of a version before 0.4.

## S3 adapter
- Own SigV4 over `effect/crypto`; `UNSIGNED-PAYLOAD` bodies; XML via `effect/encoding/Xml`. Do not sign content-length. Published AWS vectors as tests, plus `+`, spaces, Unicode, `%FF`, `//`.
- Fetch options are mandatory: `redirect:"manual"` and `decompress:false` (Bun otherwise inflates gzip objects: 40 stored bytes arrived as 6000). Check byte count on every read.
- `ObjectKey` = percent-encoded wire form from `encoding-type=url`; display names are derived and never identity. Keys with `.`/`..` segments are listed but marked unaddressable.
- Region errors: learn region once, re-sign once. Never follow redirects blindly.
- CopyObject, UploadPartCopy and CompleteMultipartUpload can return 200 with `<Error>`: require the success element.
- Guards `copySourceIfMatch`, `putIfNoneMatch`, `deleteIfMatch` tracked per remote+bucket as proven | unsupported | unknown. Always fresh HEAD, then send the header unless unsupported. 400/501 rejection of the header: record unsupported, repeat HEAD, act without. 412 = changed: keep source, report. Never drop the condition after a 412. `RemoteConnect` only reads from the provider; an opt-in write probe on a temporary key proves support by a refused false condition. Until proven, Replace/Move confirmation and Get Info name the residual race. Move works on every provider.

## Listing
- `ListObjectsV2`, delimiter `/`, 1,000 per page. Page 1 returns at once. The server keeps fetching only while a client watches; pauses at 100,000; "Load more" to 250,000. Leaving keeps the cursor so return resumes.
- S3 byte order is NOT Finder order (verified), even for name ascending. Provider order while loading, then one re-sort per completed load (folders first, natural name) anchored on selection, else first visible row. Precomputed sort keys built per page; sort yields to the event loop.
- Clients request offset windows carrying listing id + revision; act on keys, never offsets; discard stale revisions. Partial listings are labelled partial and offer prefix search.
- Cache max 500,000 entries; evict unwatched first, never a watched one; pause with a notice if only watched remain. Lost listing: `ListingExpired`, reopen by location. Own mutations invalidate affected prefixes; >30 s revalidates on open; Cmd+R forces.
- Select All freezes a server manifest of listed rows, showing e.g. "42,000 loaded items, more exist".
- Folder jobs enumerate the provider themselves. They NEVER use a listing or its caps.

## Transfers
- All bytes proxied. No bucket CORS.
- Browser upload: `Blob.slice` 16 MiB parts (grow to stay <= 10,000 parts) to `PUT /content/upload/:id/:part`; server buffers one part and forwards it. Process-wide byte-weighted budget 256 MiB. Zero-byte and small files use PutObject. Before completing: every part present and total == declared size. Tab closed: upload needs reselect or dismiss; multipart aborted.
- Download: `GET /content/object`, Range, Content-Length, safe attachment filename.
- Native: paths over RPC (`UploadPath`, `DownloadPath`), helper streams disk<->S3. Compare size+mtime before/after reading. Download to sibling temp, verify count, fsync, atomic rename without clobber. Reject `..`, absolute, NUL, symlink escape; detect case/Unicode collisions.

## Jobs (copy, move, rename, delete, native transfer)
- App-owned scope; survive a disconnected client. Client-generated id; idempotent. NDJSON journal `DATA_DIR/job/<id>.ndjson`: intent before each phase, results after, multipart id before the first part. Torn last line discarded; other corruption blocks Resume. Restart: `Interrupted`; the user picks Resume or Dismiss; never auto-resume.
- Freeze a manifest before confirming; show its count. Delete only from the manifest.
- Move/rename: copy and verify EVERY object, record the phase change, then re-HEAD source and destination before each delete. Any failed copy means zero deletes. Skips stay at source. Folder markers last.
- Refuse: self-nesting, same object via two remotes (alias: same key, size, ETag, LastModified, or same resolved address), duplicate destinations within one job. Serialize jobs with overlapping prefixes.
- >5 GB: multipart copy with metadata restated. Cross-remote: ranged GET -> multipart, hash the bytes, carry content type/encoding/disposition/language/cache-control/user metadata; confirmation says tags, ACLs, versions, object lock do not transfer.
- ETag is not a checksum; never compare across remotes.
- Ambiguous response (timeout): reconcile with HEAD before retry.
- Conflict: Ask (default), KeepBoth, Replace, Skip. Never silent overwrite.
- Delete confirmation shows name and count; never pass a version id; wording does not promise erasure on versioned buckets.
- Progress stream emits an immediate snapshot, then throttled.

## Transport
- One `FinderRpc` group. Web: WebSocket, `UiRpc` integration, `highWaterMark` + `maxPayloadLength` set. Origin and session checked on upgrade; session revalidated on every call; logout closes sockets. Login/logout/bytes on HTTP.
- Stdio: `RpcServer.layerProtocolStdio({onStdinEnd:"interrupt"})` + `layerNdjson`, logs to stderr only. Native-only calls merged into the helper's group.
- Verified wire frames. In: `{"_tag":"Request","id":"1","tag":"Echo","payload":{},"headers":[]}`, `{"_tag":"Ack","requestId":"1"}`, `{"_tag":"Interrupt","requestId":"1"}` (confirm the last in source). Out: `{"_tag":"Chunk","requestId":"1","values":[]}`, `{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":null}}`, failure `{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"E"}}]}`. Replies are out of order; each Chunk needs an Ack.

## Access
One operator password (`FIND3R_PASSWORD_FILE` / `FIND3R_PASSWORD`). Refuse to start without it unless bound to loopback. Random server session, HttpOnly SameSite=Strict cookie, Secure when `FIND3R_ORIGIN` is HTTPS, rate-limited login, Origin check on every mutation. Bucket content is untrusted: only allow-listed raster image/audio/video/PDF/plain text inline; everything else attachment; `nosniff` and sandbox CSP. SVG/HTML never inline.

## v1
| | Web | GPUI |
|---|---|---|
| Remote add/edit/test/remove, sidebar with buckets | yes | yes |
| List, icon | yes | yes |
| Column | yes | later |
| Path bar, status bar, back/forward, multi-select, keyboard, context menu | yes | yes |
| Filter; prefix search | both | filter |
| New folder, rename, move, copy, delete, job panel (cancel, resume) | yes | yes |
| Upload | picker + drop | files and folders |
| Download | files | files and folders |
| Quick Look | image, text, PDF, media | image, text; else open externally |
| Get Info | yes | yes |

Parked: gallery, favorites, recents, presigned links, proxy auth, env-bootstrapped remotes, SSR, CI, notarization.

Look and feel: macOS Finder. Translucent sidebar, unified toolbar, SF system font stack, 13px UI text, alternating rows, blue accent selection, light and dark. Long Thai and Latin names must not break layout. Keys: arrows, Shift/Cmd select, Return rename, Cmd+Down open, Cmd+Up parent, Cmd+[ ], Space Quick Look, Cmd+I, Cmd+Shift+N, Cmd+Backspace, Cmd+C/V, Cmd+Option+V move, Cmd+R, Cmd+1/2/3, type-ahead.

Time: server formats dates in one zone (`TZ`) and sends epoch + label.

Config: `FIND3R_HOST`, `FIND3R_PORT` (8080), `FIND3R_ORIGIN`, `FIND3R_DATA_DIR`, password and master key pairs, `TZ`.

## Tests
Vitest, memory layers only, >=90% coverage, a memory twin passing the same contract suite for every adapter/repository. Property test: a move failing at every possible step never deletes a source without a verified copy. Live checks live in `deploy/smoke.sh` against two DIFFERENT S3 implementations; evidence in `.eval/`. Rust replays golden frames generated from TypeScript.
