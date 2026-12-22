---
"@homelab/find3r": patch
---

Keep files safe on Cloudflare R2 when names differ only in how an accent is stored. R2 takes such names for one object, so a rename or move between them could delete the only copy.
