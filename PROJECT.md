# Project

Bun 1.5, Effect 4.2.1, TypeScript through `tsc-rs`, Vitest, Oxlint and Oxfmt, all pinned exactly.
The window for macOS and Windows is Rust with GPUI.

## Folders

```text
app/
  api/main.bun.ts        Docker entrypoint: HTTP, WebSocket RPC, static files
  web/                   Browser UI in Effect UI
  desktop/main.bun.ts    Helper inside the Mac app: the same core over stdio
  desktop/gpui/          Desktop window, in Rust
  desktop/frame/         Golden RPC frames, written by `bun run frame`
  parity/                What every app must be able to do, played by `bun run check:parity`
client/                  Browser code without rendering: adapter, repository, usecase
server/                  The core: controller/{http,rpc}, usecase, repository, adapter, entity, config
shared/config            Constants
shared/dto               Schemas, errors and the RPC group
cmd/                     One-off commands, and the release steps
lint/                    The project's Oxlint plugin
deploy/                  Dockerfile, build and smoke scripts
.github/                 Pull-request checks and the automatic release
```

## File names

`<name>.<role>.ts`, in kebab case and singular. The role matches the folder: `adapter`, `repository` or `mapper`,
`usecase`, `controller`, `entity`, `config`, `dto`. A marker before the role limits where the file may be used:

| Marker | Example | Used by |
|---|---|---|
| none | `s3.adapter.ts` | Anything the layer rules allow. It runs on any runtime. |
| `.bun` | `file.bun.adapter.ts` | Bun entrypoints and other `.bun` files. The only place for `node:`, `Bun` and `process`. |
| `.memory` | `file.memory.adapter.ts` | Tests. A working stand-in with switches for failures. |
| `.suite` | `file.suite.adapter.ts` | Tests. The behaviour every implementation must show. |

Tests sit beside their subject as `<file>.test.ts`.

## Imports

| From | May use |
|---|---|
| controller | usecase |
| usecase | repository, entity |
| repository | adapter, entity, its own mapper |
| adapter | entity |
| entity | shared |
| `app/api`, `app/desktop` | every server layer, to wire it |
| `app/web` | client layers only |

Every layer may use `shared/` and the config on its own side. Client and server never import each other. Write one `..` at most and `@/` beyond
that. Import from the defining file; there are no barrels. [`lint/policy.ts`](lint/policy.ts) enforces all of this.
