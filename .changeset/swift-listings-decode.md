---
"@homelab/find3r": patch
---

Decode S3 XML listings and canonical object keys in one pass, including a fast path for compact listings, so large buckets list more than ten times faster without changing key identity or error handling.
