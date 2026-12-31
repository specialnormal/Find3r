---
"@homelab/find3r": patch
---

Encode and decode hot listing RPC frames (`ListingWindow`, `ListingCheck`, `Row`, `Selection` and their request payloads) through a canonical JSON fast path with the original schemas as the fallback for errors and unusual shapes, keeping wire bytes identical while speeding up listing window frame codecs by an order of magnitude.
