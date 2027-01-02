---
"@homelab/find3r": patch
---

Speed up Effect S3 signing, streaming, disk I/O, and large multipart transfers (cached SigV4 signing keys, single-loop body reader, zero-copy Gather, scoped part-buffer pooling, 16 MiB disk reads, pooled 2 MiB buffered writes, and 4-way parallel multipart uploads and ranged downloads).
