**Upgrading from 0.9.0-edge.1 on Mac?** Install this update by hand once. That build downloads the ZIP, but
macOS stops its installer. Finish transfers, quit Find3r Edge, unpack the Mac ZIP and replace the whole
`Find3r-Edge.app`. Leave `~/.config/find3r-edge` in place to keep your remotes and settings.

Find3r Edge uses the same desktop window as Find3r. Its service, written in Blood 0.0.22 and C, discards panic reports
from the window. Edge sends no error reports or usage counts. After installing this build you can enable daily
checks and background downloads separately in Settings. Edge asks before restarting and stays on the Edge channel.
On Linux, Quick Look shows file details for PDFs, video and audio. Use Open in App to view or play them.

| System            | File                       | Needs                                       |
| ----------------- | -------------------------- | ------------------------------------------- |
| macOS, Apple chip | `Find3r-Edge-…-macos-arm64.zip`  | macOS 15                              |
| Linux, x86-64     | `find3r-edge-…-linux-x64.tar.gz` | glibc 2.35, libcurl, Vulkan           |
| Windows, x86-64   | `Find3r-Edge-…-windows-x64.zip`  | Windows 10 version 1903               |

- It keeps your remotes. They stay in `~/.config/find3r-edge`, on Windows in `%USERPROFILE%\.config\find3r-edge`.
- The Mac app is signed with Developer ID and notarized by Apple. Unpack the ZIP, move Find3r-Edge.app to Applications,
  then open it. macOS may confirm the first launch and ask about access to a local server, a folder or a drive.
- The Windows download is unsigned. Windows asks once. Choose "More info" and "Run anyway".
- On Linux run `./install.sh` in the unpacked folder to put it into your menu, or start `./find3r-edge` as it is.
- Check the download with `shasum -a 256 --check --ignore-missing SHA256SUMS`.
- Blood is an alpha. Use Find3r itself for what you cannot lose.
