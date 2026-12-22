---
"@homelab/find3r": patch
---

Recognise on Amazon S3 that copies in parts are protected against a source that changes meanwhile. The check used a request that Amazon refuses for small files.
