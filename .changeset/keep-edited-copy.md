---
"@homelab/find3r": patch
---

Open in App never loses your work. Every time you use it, the other app gets a fresh read-only copy, and if it changes that copy all the same, Find3r keeps it in its `kept` folder instead of deleting it when it quits, also after a crash. Find3r says so instead of downloading when that would leave less than 1 GB free on your disk. Other users of your Mac can read neither these copies nor anything else in Find3r's data folder.
