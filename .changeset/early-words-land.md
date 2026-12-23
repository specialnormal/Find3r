---
"@homelab/find3r": patch
---

When the desktop app's helper cannot start, it writes the reason to stderr. Before, the reason went where the window expects its data and was lost.
