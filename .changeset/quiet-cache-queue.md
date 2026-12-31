---
"@homelab/find3r": patch
---

Bound the cache write queue by the weight of the copies that wait, not only by task count. Bursts of large folders or previews now drop the oldest waiting copies instead of holding gigabytes in memory, while the newest copy of an address and the one being written are always kept.
