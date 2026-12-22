# File ownership

Who writes which file while Find3r is built in parallel. [spec.md](spec.md) says what to build; the interface in each
file below is the exact signature. One owner per file. Need a change in someone else's file? Ask its owner.

## Rules for everyone

- **Frozen**: `shared/**`, `server/entity/**`, `server/config/**`, every exported interface, error, `.memory.` twin and
  `.suite.` file, and `app/desktop/frame/**`. The Rust client already codes against the frames. Report a contract
  defect to the coordinator instead of working around it.
- **Adding a layer**: portable code goes in the interface's own file as `<Name>Layer`, below the interface, which stays
  as it is. Code that needs `node:`, `Bun` or `process` goes in a new `<name>.bun.<role>.ts`.
- A usecase test provides repository twins. A repository test provides adapter twins and runs its `.suite`.
- `.bun` files cannot load in Vitest and are left out of coverage. Keep them thin; `deploy/smoke.sh` must exercise them.
- Tests sit beside their subject and belong to its owner. New private files in your own folder are yours.
- `package.json`, `bun.lock`, `tsconfig.json`, `vitest.config.ts`, `lint/`, `README.md`, `PROJECT.md` and `RULES.md` are
  shared. Make small edits, re-read first, and send dependency changes to the coordinator.
- Put Bun 1.5 first on PATH: `export PATH=~/.local/share/bun-1.5/bin:~/.cargo/bin:$PATH`. The global Bun 1.3 cannot
  read this lockfile and fails with "lockfile had changes".

## Map

"Needs" is what the layer requires from its context. Names in the Layer column do not exist yet unless marked done.
It is a plan, so an owner may need fewer or more services. `Aead`, `Digest`, `Mac` and `SecureRandom` are services in
`effect/crypto`; the entrypoints provide them.

### S3

| File | Layer | Needs | Suite |
|---|---|---|---|
| `server/adapter/sigv4.adapter.ts` | signing functions | `Digest`, `Mac` | AWS vectors |
| `server/adapter/xml.adapter.ts` | pure decode and encode | none | none |
| `server/adapter/s3.adapter.ts` | `S3Layer` | `HttpClient`, `Digest`, `Mac` | `S3Suite` |
| `server/adapter/s3.bun.adapter.ts` | `S3HttpLayer`: the `HttpClient` with `redirect: "manual"`, `decompress: false` | none | smoke |
| `server/repository/object.mapper.ts` | `S3Error` to domain errors | none | none |
| `server/repository/object.repository.ts` | `ObjectLayer` | `S3` | `ObjectSuite` |

### STATE

| File | Layer | Needs | Suite |
|---|---|---|---|
| `server/adapter/vault.adapter.ts` | `VaultLayer` | `Aead`, `Digest`, `SecureRandom` | `VaultSuite` |
| `server/adapter/file.bun.adapter.ts` | `FileBunFrom(directory)` | none | smoke |
| `server/adapter/key.bun.adapter.ts` | `KeyBunFrom(option)`: env, env file, data file, Keychain | `File` | smoke |
| `server/adapter/disk.bun.adapter.ts` | `DiskBunLayer` | none | smoke |
| `server/repository/vault.repository.ts` | `VaultRepositoryLayer` | `File`, `KeySource`, `Vault` | `VaultRepositorySuite` |
| `server/repository/remote.repository.ts`, `remote.mapper.ts` | `RemoteLayer` | `File`, `Vault` | `RemoteSuite` |
| `server/repository/job.repository.ts`, `job.mapper.ts` | `JobLayer` | `File` | `JobSuite` |
| `server/repository/session.repository.ts` | `SessionLayer` | `SecureRandom` | `SessionSuite` |
| `server/repository/path.repository.ts` | `PathLayer`, `PathAbsentLayer` (**done**) | `Disk`; none | own test |
| `server/usecase/vault.usecase.ts` | `VaultUsecaseLayer` | `VaultRepository` | none |
| `server/usecase/status.usecase.ts` | `StatusUsecaseLayer` | `VaultUsecase`, `RuntimeConfig`, `CurrentTimeZone` | none |
| `server/usecase/remote.usecase.ts` | `RemoteUsecaseLayer` | `RemoteRepository`, `ObjectRepository`, `CurrentTimeZone` | none |
| `server/usecase/session.usecase.ts` | `SessionUsecaseLayer` | `SessionRepository`, `RuntimeConfig` | none |

### ENGINE

| File | Layer | Needs |
|---|---|---|
| `server/usecase/listing.usecase.ts` (search included) | `ListingUsecaseLayer` | `RemoteRepository`, `ObjectRepository`, `CurrentTimeZone` |
| `server/usecase/object.usecase.ts` | `ObjectUsecaseLayer` | the above, `ListingUsecase` |
| `server/usecase/preview.usecase.ts` | `PreviewUsecaseLayer` | `RemoteRepository`, `ObjectRepository`, `PathRepository` |
| `server/usecase/job.usecase.ts` | `JobUsecaseLayer` | `RemoteRepository`, `ObjectRepository`, `JobRepository`, `PathRepository`, `ListingUsecase`, `CurrentTimeZone` |
| `server/usecase/transfer.usecase.ts` | `TransferUsecaseLayer` | `RemoteRepository`, `ObjectRepository`, `ListingUsecase` |

Private helpers go in further `server/usecase/<name>.usecase.ts` files. After every own write, call
`ListingUsecase.invalidate`. Folder jobs call `ObjectRepository.enumerate`, never a listing.

### WEB

| File | Work |
|---|---|
| `client/adapter/finder.adapter.ts` | `FinderClient` layer over WebSocket |
| `client/adapter/content.adapter.ts` | `Content` layer over HTTP |
| `client/{config,repository,usecase}/**` | navigation, selection, keyboard, upload slicing |
| `app/web/main.ts`, `app/web/{config,controller}/**` | rendering only |
| `cmd/build-web.bun.ts` | `bun run build:web`; writes the static bundle to `.build/web` |

Start against `FinderMemoryLayer` and `ContentMemoryLayer`; no server is needed.

### GPUI

`app/desktop/gpui/**`. Replays `app/desktop/frame/<case>.{in,out}.ndjson`. `bun cmd/helper.bun.ts` is a helper with sample
data over real stdio.

### INTEGRATION

| File | Work |
|---|---|
| `server/controller/rpc/finder.controller.ts` | `FinderControllerLayer`, `NativeControllerLayer` (**done**, forwarding only) |
| `server/controller/rpc/session.controller.ts` | the `SessionGuard` layer over `SessionUsecase.check` |
| `server/controller/http/{session,content,asset}.controller.ts` | `HttpRoute` from `shared/config/transfer.config.ts` |
| `app/api/main.bun.ts` | serves `WebRpc`; provides `PathAbsentLayer`; never `NativeControllerLayer` |
| `app/desktop/main.bun.ts` | serves `HelperRpc`; provides `PathLayer` over `DiskBunLayer` |
| `deploy/{Dockerfile,gpui.sh,smoke.sh}` | the files behind `build:docker`, `build:gpui`, `smoke` |

Entrypoint order: decode `EnvConfig`, check the password rule, hold `File.lock`, run `VaultUsecase.unlock`, then serve.
Provide each stateful layer once: two copies of `ListingUsecase` or `ObjectRepository` would not share their state.

## Done by the foundation

`shared/**`, `server/entity/**`, `server/config/**`, all interfaces, twins and suites, `lint/**`, `cmd/frame.ts`,
`cmd/frame.bun.ts`, `cmd/helper.bun.ts`, `app/desktop/frame/**`.

## Review round 1 contract

ENGINE changed `shared/**`, the `FinderClient` twin, the golden frames and `app/desktop/gpui/src/contract.rs`. Everything is
additive except the first line.

- `ListingLocate` answers `{ listingId, revision, offset }`, with a null offset for no match, instead of a bare number.
  `Manifest` has gained `listingId` and `revision`. Ignore an answer whose revision is not the one on screen, and send
  `SelectionRelease` for a late manifest.
- `ObjectConflict` from an upload call asks the user a question, see [round 3](#review-round-3-contract). It can come from
  `UploadFinish` as well as from `UploadStart`.
- `UploadRequest.modifiedEpoch` is `File.lastModified`. Always send it.
- An upload that hears nothing for 30 minutes, or that a restart cut off, becomes `interrupted` with the actions
  `reselect` and `dismiss`. For `reselect` call `UploadDescribe`, let the user choose the file, and call `UploadStart` with the
  same id and that request, but with name, size and `modifiedEpoch` of the chosen file. `id-reused` means it is another file: dismiss
  the job and start with a new id. `Send.received` may be empty although parts were sent before.
- New reasons: `JobReason` `remote-changed` (start or resume after a remote moved to another server; only Dismiss helps),
  `RemoteReason` `changed` (the same for an upload), `UploadReason` `uncertain` (the file may or may not be stored; refresh the
  folder and look before sending it again).
- A file of one part is stored by its `PUT`. `UploadFinish` is still required and reports a conflict that the `PUT` met.
- Rust: `JobAction::Reselect`, `ListingPosition`, and `listing_id` and `revision` on `Manifest`. New frames:
  `listing-locate`, `selection-freeze`.

## Review round 2 contract

- `Manifest` has gained `start` and `end`, the offsets of the rows that were really frozen (`count` is always
  `end - start`). Highlight those, not the ones asked for: the listing may have had fewer rows. Always send the range that is on
  screen; a null range also takes rows that arrived since.
- Sending a part again after the upload has finished succeeds and changes nothing.
- Job journals have numbered lines. A journal from before this round counts as damaged and can only be dismissed.

## Review round 3 contract

- `Job.conflict` has a `questionId`, and `Resolution` is `{ questionId, choice, everyItem }` without `item`. The id is new
  whenever the question is, also about the same item. Keep ticks and pending answers by it. An answer to any other
  question fails with `wrong-state` and changes nothing. `JobPlan.conflict` has no id, since a plan asks nothing.
- `ObjectConflict` from an upload call has `question: { questionId, version }` instead of `version`. For Replace, start
  again with a new id, `conflict: "replace"` and `replace: <that questionId>`. It counts once. Without it, or when the
  object has changed or the server was restarted, the answer is a new `ObjectConflict`.
- Rust: `JobQuestion`, and `question_id` in `Resolution`. New frames: `job-list`, `job-resolve`.
