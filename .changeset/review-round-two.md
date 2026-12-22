---
"@homelab/find3r": patch
---

Close the gaps a second review found: a plan and a run each use one connection throughout, a move holds its copy while it deletes the source, an approved version means ETag, size and time, any lost line blocks a job record from resuming, and finishing an upload can no longer hang. Unfinished jobs recorded before this release count as damaged and can only be dismissed.
