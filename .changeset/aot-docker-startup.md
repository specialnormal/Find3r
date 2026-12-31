---
"@homelab/find3r": patch
---

The Docker image now runs a compiled AOT server binary on a minimal Alpine runtime, and first start skips disk work that is not needed until it is used.
