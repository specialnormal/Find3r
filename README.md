# Find3r

A Finder for S3. One TypeScript core serves two apps: a web app in Docker and a native macOS app.
The [specification](plan/spec/finder/spec.md) defines the behaviour. [PROJECT.md](PROJECT.md) maps the folders and
[RULES.md](RULES.md) gives the reasons.

## Try it

Run these from this folder. Docker must be running.

**1. Two S3 servers with sample data.** They live in memory and listen on this machine only.

```sh
docker compose --file deploy/remote.compose.yaml up --detach
```

**2. The web app.** The password is made up for you and kept in `deploy/.env`.

```sh
echo "FIND3R_PASSWORD=$(openssl rand -hex 12)" > deploy/.env && chmod 600 deploy/.env
docker compose --file deploy/compose.yaml up --detach --build --wait
docker network connect find3r-remote find3r-app
cat deploy/.env
```

Open <http://127.0.0.1:8080>, sign in, and choose **+** beside Remotes.

**3. The Mac app.** Needs Bun 1.5, Rust and Xcode, and no Docker of its own.

```sh
bun install --frozen-lockfile
bun run build:gpui
open .build/gpui/Find3r.app
```

macOS keeps the key to your credentials in the Keychain. After a rebuild it asks once whether the new app may read it.

**Remotes to add.** These credentials are public and only good for the two test servers.

| | Garage | Versity |
|---|---|---|
| Provider | Garage | Other S3 |
| Endpoint, web app | `http://find3r-garage:3900` | `http://find3r-versity:7070` |
| Endpoint, Mac app | `http://127.0.0.1:3900` | `http://127.0.0.1:7070` |
| Region | `garage` | `us-east-1` |
| Access key | `GKf1ad3ef1ad3ef1ad3ef1ad3e` | `find3r-local-test` |
| Secret key | `f1ad3e00` eight times: `f1ad3e00f1ad3e00f1ad3e00f1ad3e00f1ad3e00f1ad3e00f1ad3e00f1ad3e00` | `find3r-local-test-secret` |

**To stop.** `--volumes` also deletes the web app's saved remotes.

```sh
docker compose --file deploy/compose.yaml down --volumes
docker compose --file deploy/remote.compose.yaml down
```

## Develop

Needs Bun 1.5. The Mac app also needs Rust and Xcode.

```sh
bun install --frozen-lockfile
bun run lint          # oxlint with the project plugin, then the format check
bun run format        # oxfmt
bun run typecheck
bun run test --coverage   # at least 90%; the report goes to .eval/coverage
```

| Script | Does |
|---|---|
| `bun run frame` | Rewrites the golden RPC frames after an intended contract change. Review the diff. |
| `bun cmd/helper.bun.ts` | Stands in for the Mac helper: every call answers from memory over stdio. |
| `bun run build:web` | Bundles the web app into `.build/web`. |
| `bun run build:gpui` | Builds and signs `.build/gpui/Find3r.app`. |
| `bun run build:docker` | Builds the image `find3r:local`. |
| `bun run test:live` | Runs the shared suites against the real disk and Keychain, under Bun. |
| `bun run smoke` | Checks a real image against Garage and Versity in about a minute. Needs Docker. Evidence goes to `.eval/smoke`. |
| `bun run smoke:page` | Uses the image's page in WebKit and takes pictures. Needs the image and the test servers. |
| `bun run smoke:gpui` | Plays a script in the real Mac app and takes pictures in `.eval/gpui`. Needs `build:gpui` and the test servers. |

Every change needs a changeset: `bun changeset add`, `minor` for a feature and `patch` for a fix.

## Run in Docker

[Try it](#try-it) shows the commands. Leave out the network line when your S3 servers are elsewhere.

Find3r then answers on <http://127.0.0.1:8080>. `FIND3R_BIND=0.0.0.0:8080` opens it to the network; use an HTTPS proxy
and `FIND3R_ORIGIN` for anything but a trusted one. The proxy must keep the `Host` header when no origin is set.
All state is in the volume at `/data`, which must belong to uid 1000 when it is a bind mount.

## Use the web app

The keys are Finder's. On Windows and Linux, Control stands in for ⌘. A browser keeps some shortcuts for itself, so
each one also works with ⌥ (Alt) in place of ⌘.

| Keys | Or | Does |
|---|---|---|
| Arrows, Home, End, Page Up, Page Down | | Move the selection; with ⇧ extend it |
| Letters | | Jump to a name |
| Space | | Quick Look |
| Return, F2 | | Rename |
| ⌘↓, ⌘O | ⌥↓, ⌥O | Open |
| ⌘↑ | ⌥↑ | Enclosing folder |
| ⌘[ and ⌘] | ⌥← and ⌥→ | Back and forward |
| ⌘1, ⌘2, ⌘3 | ⌥1, ⌥2, ⌥3 | Icons, list, columns |
| ⌘I | ⌥I | Get Info |
| ⇧⌘N | ⌥N | New folder |
| ⌘C, ⌘V | ⌥C, ⌥V | Copy, paste |
| ⌥⌘V | ⌥M | Move here |
| ⌘⌫, Delete | ⌥⌫ | Delete, after asking |
| ⌘A, ⌘F, ⌘R | ⌥A, ⌥F, ⌥R | Select all, search, refresh |
| Escape | | Clear the selection or close |

Drop files on the window or on a folder to upload them. A dropped folder is not expanded; browsers hand over files only.

## Configure the server

| Variable | Default | Meaning |
|---|---|---|
| `FIND3R_HOST`, `FIND3R_PORT` | `127.0.0.1`, `8080` | Address to listen on. |
| `FIND3R_ORIGIN` | none | Public origin, such as `https://files.example.com`. HTTPS makes the cookie Secure. |
| `FIND3R_DATA_DIR` | required | Remotes, job journals and the vault record. One process at a time. |
| `FIND3R_PASSWORD_FILE` or `FIND3R_PASSWORD` | none | Operator password. Required unless the host is loopback. |
| `FIND3R_MASTER_KEY_FILE` or `FIND3R_MASTER_KEY` | generated | 32-byte key, in base64 or hex, that seals S3 credentials. |
| `TZ` | this machine's zone, `UTC` in Docker | The one time zone every date is shown in. |

Without a master key, first start creates `FIND3R_DATA_DIR/master.key`.
**This key is stored beside the data it protects. Anyone who copies this volume can read the credentials.**
Supply the key from another place to avoid that. Once a directory has a key source, Find3r keeps using it and
refuses to start if the key is missing or different.
