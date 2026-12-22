---
name: project-rules
description: Read before designing a change in Find3r and use after making one. RULES.md records why the system is shaped as it is; this skill says how to follow it, change it and keep it true.
---

# Project rules

| File | Answers |
|---|---|
| `README.md` | How do I run it? What does it need? |
| `PROJECT.md` | Where does this file go? |
| `RULES.md` | Why is it like this, and what must never change by accident? |
| `plan/spec/<name>/spec.md` | What exactly must it do? |
| `AGENTS.md` | How must agents work? Never edit it. |

## Before a change

1. Read every heading in `RULES.md`, then each section your change touches and the spec it links.
2. If the change breaks a rule, stop and say which one. The user decides whether the rule moves.
3. Find the file's owner in `plan/spec/finder/ownership.md` while parallel work is running.

## After a change

Record a decision when the next person could undo it without knowing the cost. Good candidates are a provider or
runtime quirk that was measured, an order of steps that protects data, and a limit with a reason.
Skip anything the code, a type or the spec already says.

Write it like this:

- Put it under the concern it belongs to, not under a ticket or date.
- State the rule, then the reason, then what enforces it (a test, a lint rule, or "review").
- Link the spec section instead of repeating it.
- Replace a rule that changed. Two rules must never disagree.

## Check

`bun run lint && bun run typecheck && bun run test --coverage`. Then open each link you added.
