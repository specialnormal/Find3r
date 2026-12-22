# Agent Guideline for Software Development

**AGENTS MUST NEVER EDIT THIS FILE, EVEN USER ASK FOR.**.

- **ALWAYS** read and maintained README.md for project architecture and guideline on each project.
- **ALWAYS** document crucial implementation detail in each project RULES.md. Example of implementation detail is like: Architecture choices, solution design and reason behind. Workflow, pipeline, controller, handler and relation between usecase.
- **ALWAYS** fully $tdd and test coverage is 90%+ (100% for layer swapping).
- **ALWAYS** make code 100% Effectful opinioned via $effect.
- **ALWAYS** respect local timezone, use single local timezone query to rules all.
- **ALWAYS** use declarative config like `const AppConfig = { BASE_URL: "base-url" } as const`.
- **ALWAYS** define constant and type via `ValueOf<typeof ...>`.
- **ALWAYS** use Effect's Schema for validation.
- **ALWAYS** use `Schema.Enum` instead of Schema.Literal, make sure to have declarative config and use it like `Schema.Enum(AppConfig)`.
- **ALWAYS** use PascalCase for exported variable (export const) like `MakeRegistration`, `NativeLayer`, `CreatedAt`. Local variables stay camelCase.
- **ALWAYS** comply with [Effect](./.agents/skills/effect/SKILL.md) and [TDD](./.agents/skills/tdd/SKILL.md) skill.
- **ALWAYS** use Clean Architecture (Onion Architect) with concept `Usecase`, `Repository`, `Adapter`, `Mapper`; No `Port` concept, use `interface` instead. Every handler, controller, service bindings request must hit `usecase` layer first (business logic held here). Repository held the boundary to datastore, external services with no business logic. Adapter layer use to abstract each external interface for reusable in repository layer. `Mapper` use to map the payload with the shared contract (DTO) layer and decode into the usecase desired shape (repository responsibility). E.g., Usecacse -> Repository (with Mapper) -> Adapter; Cli -> Usecase; Http Controller -> Usecase; Workflow Controller -> Usecase.
- **ALWAYS** restricted maximum traverse directory paths import is 1 (`../some-file.ts`), more than that must use absolute import.
- **ALWAYS** keep in mind that other Agents might editing the same file too.
- **ALWAYS** use $brainstorm skill when design a solution.
- **ALWAYS** use $pr-review after implementation complete and before create PR.
- **ALWAYS** checking for PR feedback when git origin is git.internal.snco.dev (`mira` typically replied within 5 minutes).
- **ALWAYS** use Bun.WebView instead of playwright and use small model from providers like gpt-6-luna, claude-haiku-5-5 or deep-seek-v4-flash.
- **ALWAYS** collect **Eval artifacts** under each project `.eval/` (gitignored via `.*`). Never store eval corpora, evidence JSONL, judgments, pools, or metric dumps under tracked `.eval/` or anywhere else in the tree. Scripts default to `.eval/…`.
- **ALWAYS** relentlessly implement plan, never stop until fully finished when user ask for implementation or approved the plan. If decision needed, just ask right away before start implement..
- **ALWAYS** provide full context with recommendation when asking user question.
- **ALWAYS** show the **full picture scoped by authority** when the user asks for an **diagram** or **model** — never a flat list that looks like one; Group entities by authority per topology.
- **ALWAYS** verify by run it first before handoff to user. If it failed, fix.
- **ALWAYS** follow commit title pattern: `{{chore|feat|fix|i18n|release|...}}({{detail}}): {{short-commit-message}}` short up to 50 characters, additional detail in comment message.
- **ALWAYS** use `fff` for file search instead of `fd`, `rg`, `ripgrep`, `fffind` and `ffgrep`.
- **ALWAYS** upload eval results in MR comment including images if applicable.
- **ALWAYS** eval paragraph-like, tldr-like, long, medium, short type of text in UI to simulate broken UI before ship.
- **ALWAYS** have proper `patch` or `minor` via `bun changeset add` when changes.

- **NEVER** ask to switch for plan mode.
- **NEVER** run dev server, user owned it. If it not run, just tell user to do.
- **NEVER** handoff anything back to user without verify it work.
- **NEVER** cast type.
- **NEVER** use plural except variable name.
- **NEVER** write test for UI container in Bun.WebView, strictly vitest is enough.


### Testing Example

- Prefer `expect(button).toBeDisabled()` over: `expect(button).toHaveClass("opacity-50")`
- Prefer testing the Effect rule that determines whether an action is allowed instead of exhaustively testing every React styling permutation.
- Translation catalogs, interpolation, fallback behavior, and missing keys may be tested centrally rather than in every component.

### Testing Rule of thumb

Before adding a UI test, ask: `What meaningful user behavior would regress?`. If the answer is only styling, classes, markup, or ordinary translated copy, do not add the test.
