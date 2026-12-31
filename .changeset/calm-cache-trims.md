---
"@homelab/find3r": patch
---

Cache writes no longer scan every stored entry to check the cache size, so a large cache stays fast. Trimming an over-limit cache now removes its oldest entries in one batch instead of one at a time.
