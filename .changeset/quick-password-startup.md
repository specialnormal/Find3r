---
"@homelab/find3r": patch
---

Starting the web app and signing in no longer waits for an Argon2id hash of the configured password; the in-memory password check uses a constant-time SHA-256 digest.
