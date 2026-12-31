---
"@homelab/find3r": patch
---

Index stale pane rows per held page array so scrolling, selection and resizing while old windows remain on screen no longer scan every newer page for each visible old row. The index is built lazily only when a stale row is drawn, stays bounded by the kept windows, and preserves the existing newest-page and lower-page tie-break behavior.
