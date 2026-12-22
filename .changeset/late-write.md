---
"@homelab/find3r": patch
---

Protect a file name for an hour when the provider never answered a change of it, also after a restart. A late answer could otherwise replace the only copy of another file. Find3r says which name and until when. Resuming a job asks before it takes an equal file for its own copy, and deletes a source only while its copy is still the one that was checked.
