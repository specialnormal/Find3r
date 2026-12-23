# Find3r for Mac

A native Finder window for S3, drawn with GPUI. It holds no S3 code and no stored credential: it starts the Bun helper
(`find3r-service`) and speaks the project's RPC contract over the helper's stdin and stdout.

```sh
export CARGO_TARGET_DIR=~/.cache/find3r-gpui-target
cargo test
cargo build --release
# The window with the built-in sample helper:
FIND3R_SERVICE=$CARGO_TARGET_DIR/release/find3r-fake $CARGO_TARGET_DIR/release/find3r-gpui
```

Without `FIND3R_SERVICE` the app looks for `../Resources/find3r-service` next to its own executable.

| Path | Holds |
|---|---|
| `src/wire.rs`, `src/service.rs` | NDJSON frames; the helper process and its call multiplexing |
| `src/contract.rs`, `src/client.rs` | the contract's shapes; one typed function per call |
| `src/state/` | pure rules, no GPUI: listing windows, row layout, columns, selection, history, jobs, name truncation |
| `src/finder.rs`, `src/column.rs`, `src/flow.rs` | the controller: navigation and selection; which folders are open side by side; plans, jobs, preview, forms |
| `src/pane.rs` | one folder on screen |
| `src/view/`, `src/window.rs`, `src/mac.rs` | drawing, window setup, native window dragging |
| `fake/` | `find3r-fake`: sample data, fault cases and golden-frame replay |
| `tests/` | the process client, the frames in `app/desktop/frame`, and the window |

Design rules are in [RULES.md](RULES.md).
