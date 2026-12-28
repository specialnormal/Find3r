# Find3r

<img src="deploy/icon.png" width="128" alt="The icon of Find3r: its name in white on soft lilac waves">

A Finder for S3. One TypeScript core serves two apps: a web app in Docker and a native app for macOS and Windows.
The [specification](plan/spec/finder/spec.md) and its [views](plan/spec/finder/view.md) define the behaviour. [PROJECT.md](PROJECT.md) maps the folders and
[RULES.md](RULES.md) gives the reasons.

![A bucket in column view, with a folder, its files and the details of the selected one](docs/screenshot/column.png)

Add as many remotes as you like: Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO, Garage or any other S3 server.

<img src="docs/screenshot/remote.png" width="606" alt="The Add Remote dialog with its list of providers">

## Download

The [latest release](https://github.com/specialnormal/Find3r/releases/latest) has these files. `SHA256SUMS` lists their
sums: `shasum -a 256 --check --ignore-missing SHA256SUMS`. On Windows, see below.

| File | For |
|---|---|
| `Find3r-<version>-macos-arm64.zip` | Macs with Apple silicon, macOS 13 or later |
| `Find3r-<version>-windows-x64.zip` | Windows 10 (version 1809 or later) and 11 on x64 |
| `find3r-server-<version>-linux-x64.tar.gz` | The web app on Linux, for processors with AVX2 |
| `find3r-server-<version>-linux-arm64.tar.gz` | The web app on 64-bit ARM Linux |

There is no Intel Mac build and no image in a registry. [Build the image](#run-in-docker) instead, also for Alpine,
because the servers need glibc.

**Open the Mac app.** Unpack the latest release ZIP, move Find3r to Applications and open it. macOS may ask you
to confirm the first launch. If it cannot verify the developer or the app, stop and check the download. Find3r
through 0.8.0 used ad hoc signatures. Use a newer, signed and notarized release.

macOS may ask to connect to an S3 server on your local network or to read and write files in a folder or on a drive.
Grant access only for transfers you expect. You can change it later in System Settings under Privacy & Security.

**Open the Windows app.** This version was checked on GitHub's Windows runner and has not been tried on a physical PC yet.

1. In PowerShell, compare `(Get-FileHash .\Find3r-*-windows-x64.zip).Hash` with the line in `SHA256SUMS`. Capital
   letters make no difference.
2. Unpack everything: right-click the zip and choose Extract All. Keep the files together, because `Find3r.exe` needs
   `find3r-service.exe` beside it. Opening it inside the zip does not work.
3. Open `Find3r.exe`. It is not signed, so Windows SmartScreen says "Windows protected your PC". Choose More info, then
   Run anyway.

If Smart App Control is on, Windows 11 may block the app without that choice. It has no exception for a single app.
Leave it on all the same, and use [the web app](#run-in-docker) if it blocks Find3r.

**Start the server.** It answers on <http://127.0.0.1:8080>, and [these variables](#configure-the-server) change that.

```sh
tar -xzf find3r-server-*-linux-*.tar.gz
cd find3r-server-*/
FIND3R_DATA_DIR="$HOME/.find3r" ./find3r-server
```

Keep the `web` folder beside `find3r-server`.

**Need help?** Choose **Get Help** in the Help menu or in Settings, or read [Help with Find3r](SUPPORT.md).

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

Its data is in `~/.config/find3r`. To try something with other data, name another folder:
`open -n --env FIND3R_DATA_DIR=/tmp/find3r-test .build/gpui/Find3r.app`.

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
| `bun run parity` | Records the parity scenarios again after an intended change. Review the diff. |
| `bun run check:parity` | Plays every feature in the web app and in this computer's desktop app, and compares what is seen. Add `web`, `mac` or `windows` for one app. `mac` needs macOS and Rust, `windows` needs Windows and Rust. Every pull request runs the part it can break. |
| `bun run icon` | On a Mac, draws the icons of the Windows app and of the page again after a change to `deploy/icon.png`. |
| `bun cmd/helper.bun.ts` | Stands in for the Mac helper: every call answers from memory over stdio. |
| `bun run build:web` | Bundles the web app into `.build/web`. |
| `bun run build:gpui` | Builds and signs `.build/gpui/Find3r.app`. |
| `bun run pack:mac` | Packs that app into `.build/release` and checks the unpacked copy. |
| `bun run build:windows` | On Windows, builds `.build/windows/Find3r`. Needs Rust and the Visual Studio C++ tools with a Windows SDK. |
| `bun run pack:windows` | Packs that folder into `.build/release` and checks the unpacked copy, with a download by its helper. |
| `bun run smoke:windows` | On Windows, opens the unpacked app and takes its picture. Evidence goes to `.eval/windows`. |
| `bun run scene:windows` | After that, uses the app with the scripted helper and takes a picture of each step: one for this README (`readme.png`), then the sidebar, the narrowest window, the menu, two questions, four previews and Settings. It moves the real pointer and presses real keys. |
| `bun run update:windows` | On Windows, builds three trial apps and lets one update itself to the next: while another Find3r holds the folder, after that, and to a helper that does not start. |
| `bun run pack:server` | On Linux, compiles and packs the web server for this processor, and runs it. |
| `bun run build:docker` | Builds the image `find3r:local`. |
| `bun run test:live` | Runs the shared suites against the real disk and password store, under Bun, on macOS, Linux and Windows. It also compiles the desktop helper and downloads with it; `FIND3R_HELPER` names a helper that is built already. |
| `bun run smoke` | Checks a real image against Garage and Versity in about a minute. Needs Docker. Evidence goes to `.eval/smoke`. |
| `bun run smoke:page` | Uses the image's page in WebKit and takes pictures. Needs the image and the test servers. |
| `bun run smoke:gpui` | Plays a script in the real Mac app and takes pictures in `.eval/gpui`. Needs `build:gpui` and the test servers. |
| `bun run check:large` | Takes a 6 GiB file through every kind of transfer on Garage and Versity, with the Mac helper. Needs macOS, Docker, ten minutes, 55 GB free on the Mac and 45 GB inside Docker. Evidence goes to `.eval/large`. |
| `bun run check:live` | Checks real accounts at Amazon S3 and Cloudflare R2. See [below](#check-a-real-provider). |

Every pull request needs a changeset, or its check fails: `bun changeset add`, `minor` for a feature and `patch` for a
fix. A change that no user can notice takes an empty one, `bun changeset add --empty`. Its text becomes the release notes.

### Check a real provider

```sh
FIND3R_LIVE_AWS=~/aws.txt FIND3R_LIVE_R2=~/r2.txt bun run check:live   # or only one of them
```

Each file holds `endpoint`, `region`, `bucket`, `access_key_id`, `secret_access_key` and, if there is one,
`session_token`, one `name=value` to a line. Run `chmod 600` on it. Copy the endpoint without the bucket that
Cloudflare's dashboard adds to it. The file for R2 must name a host of `r2.cloudflarestorage.com`. The bucket must
exist and must never have kept versions. [live.sh](deploy/live.sh) lists the permissions the key needs. The check
works below a new random prefix, touches nothing outside it, and removes what it made, also after a failure or Ctrl+C.
It writes nothing until the provider has said that the bucket keeps no versions and has listed the objects and open
uploads below the prefix. Only `kill -9` leaves something behind, below the prefix that the first line names. It ends
with what did not pass, and lists checks that the provider did not answer apart from failed ones. The exit code is 1 for
both. A table shows which conditions the provider enforces.

### Release

Merge to `main`. If a changeset is waiting, [release.yml](.github/workflows/release.yml) raises the version in
`package.json`, writes `CHANGELOG.md` on the branch `release/version`, and opens or updates a version pull request to
`main` so the version commit reaches `main` through the merge queue. Once that version pull request merges to `main`,
[release.yml](.github/workflows/release.yml) locates the exact first-parent commit that introduced the unpublished
version, builds and checks every file from that commit, tags it, and publishes the release. Do not edit a version by
hand.

- **Mac signing** runs on a fresh Mac after the build. Limit the GitHub environment `mac-release` to the `main` and
  `edge` branches. Set its variable `APPLE_TEAM_ID` and four environment secrets. `APPLE_CERTIFICATE` is the base64
  encoding of an encrypted Developer ID Application .p12 including its private key. `APPLE_CERTIFICATE_PASSWORD` unlocks
  it. `APPLE_ID` and a dedicated [app-specific password](https://support.apple.com/en-us/102654) in `APPLE_APP_PASSWORD`
  are for Apple's notary service. Keep these out of the repository. Local builds and pull requests need none of them.
  If the **staple** job times out, use **Re-run failed jobs** on the release. It checks the saved submission ID
  and signed ZIP again. Keep the `mac-signed-…` and `mac-receipt-…` artifacts together until publication.
  If **sign** lost Apple's reply, use **Re-run all jobs** on a run with this workflow to look up that exact upload.
  A missing or ambiguous match blocks publication. Never retry a pre-upgrade submission from the old workflow.
- **Desktop updates** use two additional GitHub environments. Restrict `desktop-main` to the `main` branch and
  `desktop-edge` to `edge`. In each, set `DESKTOP_SIGNING_KEY` to that channel's own Ed25519 private key in PEM
  format. Only its public key belongs in [desktop.json](deploy/desktop.json). Keep a secure backup. Existing apps
  trust that key, so a replacement key requires a transition release or a manual install.
  Each release workflow passes the secret by name to [announce.yml](.github/workflows/announce.yml). Keep the
  key in its branch environment. After publication the job checks the public tag and downloads against the build
  artifacts and publishes the signed channel file on `desktop-updates`. If a service outage or environment setting
  blocked the announcement, fix the cause and rerun failed jobs while the artifacts still exist. A rerun uses
  the original workflow, so a workflow fix takes effect with the next release. The previous announcement stays available.
- **Automatic version pull requests** require **Settings → Actions → General → Workflow permissions → Allow GitHub
  Actions to create and approve pull requests** (without it the workflow still pushes `release/version` and prints a
  link to open the pull request).
- **Reports** go to the Sentry project whose DSN is in the repository variable `FIND3R_REPORT_DSN` (**Settings → Secrets
  and variables → Actions → Variables**). It is no secret, since every download contains it. Without it a release reports
  nothing and shows no notice. In Sentry, under the project's **Settings → Security & Privacy**, turn on **Prevent
  Storing of IP Addresses** and add two rules to **Advanced Data Scrubbing**: remove anything from `$user.geo` and from
  `$user.geo.**`. Without them Sentry keeps the city it guesses from the address, even though it drops the address.
  Limit the rate of the key too if the plan offers it, since anybody can read the key.
- **Enforcing CI in the merge queue** is optional and controlled by the repository ruleset: under **Settings → Rules →
  Rulesets → `main` → Require status checks to pass**, add the check **`Gate`** (from workflow `CI`). Bot-made pull
  requests get workflow runs that wait for approval; the maintainer presses **"Approve workflows to run"**, waits for
  the checks to pass, and then adds the pull request to the merge queue. Without `Gate` required on `main`, `ci.yml`
  still runs and reports `Gate`, and conservatively runs every slow check whenever the event's base commit has no
  successful `ci.yml` run.
- **Recovering a failed release.** Open the failed run under Actions and choose "Re-run failed jobs" (safe at any point,
  including after the tag exists). If a fix PR merges on top of an unpublished release commit `A`, the next run builds
  and publishes `A` first and then opens the next version pull request from current `main`. If an unpublished version
  commit does not match `changeset version` on its first parent (for example, a feature PR merged ahead of a version PR
  when `Gate` was not enforced), it is never published; when pending changesets exist, `release.yml` moves on
  automatically and opens the next version pull request. If a pure release commit `A` itself is broken and cannot pass
  the build, merge a fix with a changeset and manually dispatch [release.yml](.github/workflows/release.yml) on `main`
  with **`skip_unpublished = true`**. Never make a version commit with plain `changeset version`: it lists notes in an
  order that differs between machines, and the check would refuse it. The workflow's own version pull request sorts them.

## Find3r Edge

<img src="deploy/edge-icon.png" width="96" alt="The icon of Find3r Edge">

The `edge` branch builds Find3r a second time, for macOS, Linux and Windows. It has the same window and the same features,
except that Quick Look on Linux shows no PDF, video or sound.
Its service is written in [Blood](https://github.com/anomalyco/blood) and C, in [`edge/service`](edge/service), and there
is no JavaScript runtime in it, so the app takes a quarter of the space. [RULES.md](RULES.md#edge) says how it works, and
how it is held against the main line. Blood is an alpha: use Find3r itself for what you cannot lose.

| System             | File                                      | Needs                                               |
| ------------------ | ----------------------------------------- | --------------------------------------------------- |
| macOS, Apple chip  | `Find3r-Edge-<version>-macos-arm64.zip`   | macOS 15                                            |
| Linux, x86-64      | `find3r-edge-<version>-linux-x64.tar.gz`  | glibc 2.35, libcurl, Vulkan, X11 or Wayland         |
| Windows, x86-64    | `Find3r-Edge-<version>-windows-x64.zip`   | Windows 10 version 1903                             |

On macOS follow the Mac instructions above with **Find3r-Edge.app**. macOS keeps its permissions separate from Find3r.
On Linux, `./install.sh` in the unpacked folder puts the app into your menu, without root, and `./install.sh remove` takes
it away again. The script uses `flock` from util-linux to avoid replacing or removing the app during an update.
The recovery folder is `.find3r-edge.update` beside the installation.

Edge keeps its data in `~/.config/find3r-edge`, on Windows in `%USERPROFILE%\.config\find3r-edge`. You can use it beside
Find3r, but you must add your remotes again. Builds before 0.6.0-edge.1 kept theirs in
`~/Library/Application Support/Find3r Edge`. Add those again too. Edge checks only for Edge builds when you allow it.
Follow the [desktop update instructions](#settings) after installing the first build with the Update button.

Keep `edge` in sync after changes land on `main`, even when the version stays the same. From a branch based on the latest
`origin/edge`, merge `origin/main` and open a pull request to `edge`. Use a merge commit so Git can tell which changes
have landed. After fetching, `git log --oneline origin/edge..origin/main` lists anything still missing. CI warns about
those commits on pull requests to `edge`. When the main version changes, set `APP_VERSION` in
[`app_entity.blood`](edge/service/src/entity/app_entity.blood) to that version. In the same PR, set `FIND3R_EDGE_VERSION`
in [`edge.yml`](.github/workflows/edge.yml) to the same version with `-edge.1` appended.

Every push to `edge` publishes a prerelease. To build it yourself, install the Blood that `workspace.blood` names, Clang
16 or newer and what the window needs, then run the line for your system:

```sh
bun cmd/native.bun.ts && bash deploy/native.sh && (cd edge/service && blood test)

bash deploy/edge-mac.sh
bash deploy/edge-linux.sh && bash deploy/edge-look.sh
deploy\curl.ps1; bun cmd/edge.bun.ts service; bun cmd/windows.bun.ts build edge; bun cmd/windows.bun.ts pack edge
```

With the test servers running, this plays a script in the real window of the Mac and leaves pictures in `.eval/gpui/`:

```sh
APP=.build/edge/Find3r-Edge.app bash deploy/drive.sh
```

## Run in Docker

[Try it](#try-it) shows the commands. Leave out the network line when your S3 servers are elsewhere.

Find3r then answers on <http://127.0.0.1:8080>. `FIND3R_BIND=0.0.0.0:8080` opens it to the network; use an HTTPS proxy
and `FIND3R_ORIGIN` for anything but a trusted one. The proxy must keep the `Host` header when no origin is set.
All state is in the volume at `/data`, which must belong to uid 1000 when it is a bind mount.

## Use Find3r

Both apps show a folder as icons, list, columns or gallery, grouped by name, kind, date modified or size, and sorted by
the same fields in either direction. The three menus are in the toolbar, and in the menu of an empty spot. View Options
(⌘J) has the rest. Info follows the selection. The Mac app and the browser remember this look for all folders.

![The Mac app in column view, grouped by kind, with the Group By menu](docs/screenshot/group.png)

![The Windows app with a list of files, a menu button at the upper left and the window buttons of Windows](docs/screenshot/windows.png)

![The web app with icons grouped by kind](docs/screenshot/web.png)

To add a remote, choose your provider. The form says where to find the key and asks only for what that provider needs. It
connects before it saves, and says what to check when that fails. If your key is for certain buckets only, enter their
names.

![The form for a new remote: a row of providers, the fields that one needs, and Connect](docs/screenshot/connect.png)

Quick Look shows images, animated GIFs, texts, PDFs, MP4 videos, and M4A and MP3 sounds. The desktop app takes PDFs up to
64 MB and media up to 256 MB, and reads both with what macOS and Windows bring along, so it carries no reader of its own.
Page Up and Page Down turn the pages, and P plays and pauses.

Gallery previews images up to 8 MB and the start of a text when the selection rests, so moving through it reads from
your provider. The other views read a file only when you ask.

On the Mac, Open in App gives the other app a fresh read-only copy each time, so save your changes elsewhere and upload
them. If an app changes the copy all the same, Find3r keeps it in `~/.config/find3r/kept` when it
quits. It refuses a copy that would leave less than 1 GB free on your disk.

Drag rows onto a folder, a column, a bucket or a step of the path. Within a bucket this moves them, to another bucket it
copies them, and ⌥ (Ctrl in the Windows app) always copies. Find3r says which before you let go, and asks first when a
name is already taken or there is something you should know.

The apps do the same things apart from [a short list](shared/config/feature.config.ts), with a reason for each.

The keys are Finder's, and the same in the Mac app and the web app. In a browser on Windows and Linux, Control stands in
for ⌘. A browser
keeps some shortcuts for itself, so there each one also works with ⌥ (Alt) in place of ⌘.

| Keys | Or, in a browser | Does |
|---|---|---|
| Arrows, Home, End, Page Up, Page Down | | Move the selection; with ⇧ extend it |
| Letters | | Jump to a name |
| Space | | Quick Look |
| Return, F2 | | Rename |
| ⌘↓, ⌘O | ⌥↓, ⌥O | Open |
| ⌘↑ | ⌥↑ | Enclosing folder |
| ⌘[ and ⌘] | ⌥← and ⌥→ | Back and forward |
| ⌘1, ⌘2, ⌘3, ⌘4 | ⌥1, ⌥2, ⌥3, ⌥4 | Icons, list, columns, gallery |
| ← and → | | In columns, between folders |
| ⌘J | ⌥J | View Options |
| ⌘I | ⌥I | Get Info |
| ⇧⌘N | ⌥N | New folder |
| ⌘C, ⌘V | ⌥C, ⌥V | Copy, paste |
| ⌥⌘V | ⌥M | Move here |
| ⌘⌫, Delete | ⌥⌫ | Delete, after asking |
| ⌘A, ⌘F, ⌘R | ⌥A, ⌥F, ⌥R | Select all, search, refresh |
| ⌘, | ⌥, | Settings |
| Escape | | Clear the selection or close |

In the Windows app, Ctrl stands in for ⌘ and Alt for ⌥, and Explorer's own keys work as well. The button at the upper left
opens the menu that a Mac has at the top of the screen.

| Keys on Windows | Does |
|---|---|
| Enter, F2 | Rename |
| Ctrl+↓, Ctrl+O | Open |
| Alt+↑, Ctrl+↑ | Enclosing folder |
| Alt+← and Alt+→, Ctrl+[ and Ctrl+] | Back and forward |
| Delete, Ctrl+Backspace | Delete, after asking |
| F5, Ctrl+R | Refresh |
| Ctrl+U, Ctrl+Shift+U | Upload files, upload a folder |
| Ctrl+Shift+N | New folder |
| Ctrl+, | Settings |
| Ctrl+C, Ctrl+V, Ctrl+Alt+V | Copy, paste, move here |
| Ctrl and a click | Add a row to the selection or take it out |
| Ctrl while dragging | Copy instead of move |

Drop files on the window or on a folder to upload them. The desktop apps also take folders; browsers hand over files only.

### Settings

Settings (⌘, on a Mac, Ctrl+, on Windows, or below the sidebar of the web app) show the version, look for a newer one,
turn reports off and on, and clear the cache.

**Updates are optional.** After adding a remote, you can allow a daily check. **Check Now** checks once.
Allowing daily checks leaves background downloads off until you select **Download updates in the background**.
Turning daily checks off stops automatic downloads too. [Privacy](PRIVACY.md#looking-for-new-versions) lists the
requests that go to GitHub.

**On the desktop**, install the first release with this feature by hand. Keep the app in its own writable folder
with its original name and files. Find3r follows stable releases. Find3r Edge follows Edge builds, including new
commits with the same version number. The two keep their own data and preferences.

**Mac users need one manual upgrade** if running Find3r 0.9.0, Find3r 0.9.1 or Find3r Edge 0.9.0-edge.1.
These versions can download an update, but macOS stops their installer. Finish transfers and quit the app.
Unpack the Mac ZIP for the same channel and replace the whole `Find3r.app` or `Find3r-Edge.app` in its current
location. Keep your remotes and settings in the existing [data folder](#where-your-data-is).

1. Open **Update** in the toolbar to see the installed and offered versions and the release notes. Choose
   **Download update** for a single download, or **Skip version** to ignore that build.
2. A verified download is ready when **Install update** appears. Select it, then choose **Later** to keep the
   download or **Restart now** to install. Finish pending transfers and answer any conflicts first.
3. Find3r saves your workspace, replaces the app and its helper together and reopens. A failed start restores
   the previous app. If the folder is read-only, renamed or contains other files, use the release notes to
   download a fresh copy. The Windows executables still have no Authenticode signature.

If the computer loses power mid-install, quit both copies. Keep the hidden folder beside the app
(`.Find3r.app.update` on Mac or `.Find3r.update` on Windows). The `pending` file describes the last step.
If startup never completed, move the interrupted app aside and restore the intact `previous` folder under
the original app name, or unpack a fresh release. Keep the backup until the app and your data open correctly.
Move the recovery folder aside before trying another update. Leave the [data folder](#where-your-data-is) alone.

**On the web**, the server checks for releases when allowed. The administrator upgrades the server.
After it reconnects to a changed server or page build, the tab offers **Reload Find3r**. Finish any transfers
first. The tab waits for your click.

**Find3r sends error reports, usage counts, timings and transfer totals to its developer, unless you turn it off.** It says so
below the sidebar at the first start, with a button for each answer, and again when a new version sends more. Nothing is noted before that notice was on the screen, and nothing is sent
before you press OK or an hour has passed since. You can change your mind in Settings at any time; a no also throws away
what was not sent yet. When you close the desktop app, its helper stays for up to three seconds to send what is left. What
goes to [sentry.io](https://sentry.io) is this and nothing else:

- **When Find3r, its window or its web page has a bug:** the kind of error, such as `TypeError`, and the places in Find3r's own code that led to it.
  Never its message. Five a day at most, and each one once a day.
- **Counts:** starts, days on which Find3r ran, jobs that ended by kind and result, new connections by provider and result,
  and failed requests by reason.
- **Timings:** how long Find3r took to start, a folder took to open (by provider, from the cache or not, and result) and
  a job took (by kind and result), in rounded milliseconds.
- **Transfer totals,** once an hour and when Find3r closes: how many files arrived whole by upload and by download, their bytes
  together, and how many requests Find3r sent to storage to list something or to read what is known about an object or a bucket. A copy from one
  storage to another is an upload and a download, and one inside a storage is neither. Bytes are rounded to two digits and to
  1,000 at least, and are left out until ten transfers are in them.
- **With all of them:** the version of Find3r, whether it is the web app, a desktop app or Find3r Edge, the system (such as `darwin`) and the
  processor (such as `arm64`).

There are no names of files or buckets in it, no addresses of providers, no keys, and no number that stands for you or
your computer. Whoever receives a request sees the IP address it comes from; Find3r asks sentry.io not to store it. Only
the downloads of a release report anything, also those of Find3r Edge. Builds you make yourself never do.

[PRIVACY.md](PRIVACY.md) says the same for people who only use Find3r.

![Settings with the version, a daily look for new ones, reports, and the size of the cache](docs/screenshot/setting.png)

## Where your data is

| | Folder |
|---|---|
| Mac and Windows app | `.config/find3r` in your home folder |
| Find3r Edge | `.config/find3r-edge` in your home folder |
| Docker | the volume at `/data` |
| Any other place | what `FIND3R_DATA_DIR` names, for the desktop apps too |

`find3r.db` holds your remotes, encrypted. `master.key` in the same folder opens it, so **a copy of the whole folder is
enough to read your credentials**. Back it up only to places you trust. The app never asks the Keychain or the Windows
Credential Manager.

`cache.db` holds the folders, bucket lists and small previews you looked at, encrypted with the same key, so that they show at once the next time. It
may be deleted at any time, also in Settings, and need not be in a backup. `update.json` holds your update choices
and the last release record. `update-main` or `update-edge` holds a pending desktop download. `report.json` holds
your choice about reports and what could not be sent yet.

On a Windows domain with roaming profiles this folder travels between computers. Set `FIND3R_DATA_DIR` to a folder below
`%LOCALAPPDATA%` if you do not want that.

**Coming from version 0.3 or earlier:** the first start moves everything here. If your Mac has remotes, macOS asks for the
old key in the Keychain once, and never again. An older version does not open after that.

## Configure the server

| Variable | Default | Meaning |
|---|---|---|
| `FIND3R_HOST`, `FIND3R_PORT` | `127.0.0.1`, `8080` | Address to listen on. |
| `FIND3R_ORIGIN` | none | Public origin, such as `https://files.example.com`. HTTPS makes the cookie Secure. |
| `FIND3R_DATA_DIR` | required | Remotes, job journals and the key. One process at a time. |
| `FIND3R_PASSWORD_FILE` or `FIND3R_PASSWORD` | none | Operator password. Required unless the host is loopback. |
| `FIND3R_MASTER_KEY_FILE` or `FIND3R_MASTER_KEY` | generated | 32-byte key, in base64 or hex, that seals S3 credentials. |
| `FIND3R_UPDATE_CHECK` | `true` | `false` disables release checks and desktop downloads, including manual checks. It also applies to Edge. |
| `FIND3R_REPORT` | `true` | `false` sends no error reports, usage counts, timings and transfer totals, whatever anybody chooses, and Settings say so. The desktop apps read it too. |
| `TZ` | this machine's zone, `UTC` in Docker | The one time zone every date is shown in. |

Without a master key, first start creates `FIND3R_DATA_DIR/master.key`.
**This key is stored beside the data it protects. Anyone who copies this volume can read the credentials.**
When the file belongs to another user and others can read it, the log says how to close it.
Supply the key from another place to avoid that. Once a directory has a key source, Find3r keeps using it and
refuses to start if the key is missing or different.

## License

Find3r is under the [MIT License](LICENSE). You may use, change, share and sell it, also at work and in closed
products. There is no warranty.

- **If you share it**, changed or not, keep the copyright line and the license text. Copying the `LICENSE` file along is
  enough. Every download already holds it: beside `find3r-server`, in `Find3r.app/Contents/Resources`, and in the image
  at `/opt/find3r`.
- **If you contribute**, your change is under the same license.
- **Libraries keep their own licenses.** `THIRD-PARTY-NOTICES.txt`, beside `LICENSE` in every download, holds their texts.
  Keep it along too. The build fails when one is missing or not allowed. Two parts of Bun, WebKit and TinyCC, are under
  the LGPL; the file says how to put in your own version of them.
  Before adding one,
  check that it allows use in an MIT program: MIT, Apache-2.0, BSD, ISC and Zlib do, GPL and AGPL do not fit the
  downloads.
