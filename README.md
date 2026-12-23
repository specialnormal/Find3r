# Find3r Edge (Blood 0.0.19)

<img src="deploy/icon.svg" width="128" alt="The icon of Find3r: a 3 made of three folders">

> **Edge / Pre-alpha release line (`0.3.0-edge.1`)**: A full-stack rewrite of Find3r in **Blood 0.0.19** — one pure-Blood domain contract (`shared/`), one Clean Architecture core (`server/`), a single-process native Metal GPU desktop app (`app/desktop/` using `pkg/ui`), and a native HTTP server (`app/server/` using `pkg/http`).
>
> For the stable TypeScript + Rust/GPUI release line, see branch `main`. The [specification](plan/spec/finder/spec.md), [views spec](plan/spec/finder/view.md), and [RULES.md](RULES.md) remain the behavioural reference.

## Workspace Layout

| Member | Role | Capabilities |
|---|---|---|
| [`shared/`](shared/package.blood) | Domain DTOs (`ViewMode`, `GroupField`, `SortField`, `SortDir`, `MediaKind`, `Remote`, `Bucket`, `ObjectEntry`, `GroupSpan`, `Listing`, `AppStatus`) and Finder media/size formatting | `caps: []` (zero host I/O) |
| [`server/`](server/package.blood) | Clean Architecture (`S3Adapter` service + `S3Adapter.Memory`, `repository`, `ListingUsecase` natural sorting & Finder grouping, `StatusUsecase`) | Pure Blood services via `needs` / `provide` |
| [`app/desktop/`](app/desktop/package.blood) | Native macOS/Linux GPU Finder app (`pkg/ui` + `ui.app.run`) linking `server` directly in-process — zero stdio helper | `ui` + `ui.app` (`allow_ffi: true`) |
| [`app/server/`](app/server/package.blood) | Native HTTP server (`pkg/http`) serving `/`, `/health`, `/api/status`, `/api/remotes`, `/api/listing` | `http` (`Clock`, `Fs`, `Net`, `Process`, `Random`, `Scheduler`) |

## Requirements

- **Blood `0.0.19`** on `PATH` (`export PATH="$HOME/.blood/bin:$PATH"` and `blood --version` -> `blood 0.0.19`)
- **macOS 15+** on Apple Silicon (`arm64`) with Xcode Command Line Tools for `Find3r-Edge.app` Metal rendering and `codesign`
- **Clang + LLD** on Linux x64 (`ubuntu-24.04`) for `check`, `test`, and `find3r-edge-server`

## Build, Test & Run

Run from the repository root (`workspace.blood`):

```sh
export PATH="$HOME/.blood/bin:$PATH"

# Typecheck and run all workspace tests (shared, server, desktop, web_server)
blood check
blood test

# Run the native desktop app interactively
blood run desktop.main

# Render a headless Metal GPU screenshot (1200x760)
blood run desktop.main -- --headless-render .eval/edge-preview.png --frames 2

# Build, ad-hoc sign, and pack Find3r-Edge.app (macOS arm64)
bash deploy/edge-mac.sh

# Run the native HTTP server (defaults to http://127.0.0.1:8080, override with FIND3R_PORT)
blood run web_server.main
```

## Known Pre-Alpha Caveats

- **In-memory S3 sample remotes (`S3Adapter.Memory`)**: Blood's `tls` and `std.crypto` packages are early pre-alpha and unaudited, so `edge` ships pre-seeded with Find3r's Garage and Versity sample remotes rather than production SigV4/TLS connections.
- **IPv4 loopback listener**: `pkg/http` listens on IPv4 `127.0.0.1:<port>`.
- **Browser WebAssembly (`pkg/ui/web`)**: Compiling `pkg/ui/web` to WebAssembly requires `wasm-ld` on the host; when `wasm-ld` is absent, `app/server` compiles and runs natively as the HTTP API + landing server.
- **Ad-hoc macOS signing**: `Find3r-Edge.app` is ad-hoc signed (`dev.snco.find3r.edge`) and not notarized. If downloaded from GitHub Releases, clear quarantine with:
  ```sh
  xattr -dr com.apple.quarantine /Applications/Find3r-Edge.app
  ```

## License

Find3r is under the [MIT License](LICENSE).
