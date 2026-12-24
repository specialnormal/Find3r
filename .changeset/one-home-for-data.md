---
"@homelab/find3r": minor
---

Find3r no longer uses the macOS Keychain or the Windows Credential Manager, so nothing asks for a password any more. Your remotes now live in one encrypted database in `~/.config/find3r`, the same place on every system, with the key beside it. The first start moves everything there; on a Mac with saved remotes, macOS asks for the old key one last time. An older version does not open after that. `FIND3R_DATA_DIR` still names another folder. The Mac and Windows apps no longer warn about the place of the key.
