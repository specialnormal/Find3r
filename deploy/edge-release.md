Find3r Edge is Find3r with another service inside. The window and the features are the same. The service is now written
wholly in Blood 0.0.22 and C: there is no Bun and no JavaScript in the app any more, and it takes a quarter of the space.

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
