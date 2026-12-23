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
| `src/state/` | pure rules, no GPUI: listing windows, layout with groups, gallery strip, columns, selection, drag rules, history, jobs, name truncation |
| `src/finder.rs`, `src/column.rs`, `src/flow.rs` | the controller: navigation and selection; which folders are open side by side; plans, jobs, preview, forms |
| `src/search.rs`, `src/gallery.rs`, `src/picture.rs`, `src/carry.rs` | the search field; the large preview; image decoding within limits; dragging rows |
| `src/action.rs` | every command with its key, menu and feature |
| `src/pane.rs` | one folder on screen |
| `src/view/`, `src/window.rs`, `src/native/` | drawing, window setup, native window dragging |
| `fake/` | `find3r-fake`: sample data, fault cases, golden-frame replay, and the recorded world of the parity scenarios |
| `tests/` | the process client, the frames in `app/desktop/frame`, the window, the shared layouts in `app/parity/section.json`, and the parity player |

Design rules are in [RULES.md](RULES.md).
