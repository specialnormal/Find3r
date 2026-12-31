---
"@homelab/find3r": patch
---

A running job no longer reloads every watched listing every second. Changed folders refresh after a quiet period or a bounded wait, and always at job end, while manual refreshes stay immediate. Listing reloads coalesce repeated changes and skip rewriting a cache copy whose rows did not change.
