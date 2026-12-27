import { Context, Effect, Schema } from "effect"

import type { ValueOf } from "@/shared/config/value.config"

export const MacLine = { STABLE: "main", EDGE: "edge" } as const
export type MacLine = ValueOf<typeof MacLine>
const Action = { SUBMIT: "submit", RECOVER: "recover", LEGACY: "legacy", RESUME: "resume" } as const
export const MacCommit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))

// The old runner discarded the signed ZIP on timeout. Only this exact candidate may use its Apple ticket.
const Recovery = {
  commit: "1e8d35c00e7978454c5ea8d00e76101fcbe88987b9f00fa23636a837967a50f3",
  candidateRun: 51978520830,
  candidateId: 17924748974,
  candidateHash: "0595ab47a36da499236c814154d68b908db12366e14995f71e3b8c402196afb0",
  submission: "3a494742-d34d-4f4f-93d5-d724cfcae0c3"
} as const

export class MacError extends Schema.TaggedError<MacError>()("MacError", { message: Schema.String }) {}

const repository = Schema.Struct({ full_name: Schema.String })
export const MacRun = Schema.Struct({
  id: Schema.Int,
  run_attempt: Schema.Int,
  head_branch: Schema.String,
  head_sha: MacCommit,
  event: Schema.String,
  path: Schema.String,
  repository,
  head_repository: repository
})
export interface MacRun extends Schema.Schema.Type<typeof MacRun> {}

export const MacArtifact = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  expired: Schema.Boolean,
  workflow_run: Schema.Struct({ id: Schema.Int })
})
export interface MacArtifact extends Schema.Schema.Type<typeof MacArtifact> {}

export interface MacStoreInterface {
  readonly artifact: (name: string) => Effect.Effect<ReadonlyArray<MacArtifact>, MacError>
  readonly run: (id: number) => Effect.Effect<MacRun, MacError>
}
export class MacStore extends Context.Service<MacStore, MacStoreInterface>()("find3r/MacStore") {}

const trusted = (run: MacRun, repo: string, line: MacLine, id: number) =>
  run.id === id &&
  run.repository.full_name === repo &&
  run.head_repository.full_name === repo &&
  run.head_branch === line &&
  run.path === (line === MacLine.STABLE ? ".github/workflows/release.yml" : ".github/workflows/edge.yml")

export const FindMac = Effect.fn("FindMac")(function* (repo: string, line: MacLine, commit: string) {
  const store = yield* MacStore
  const legacy = line === MacLine.STABLE && commit === Recovery.commit
  if (legacy) {
    const run = yield* store.run(Recovery.candidateRun)
    if (
      !trusted(run, repo, line, Recovery.candidateRun) ||
      run.head_sha !== commit ||
      run.event !== "push" ||
      run.run_attempt !== 2
    ) {
      return yield* new MacError({ message: "The original Mac submission has changed." })
    }
  }
  const key = `${line}-${commit}`
  const lookup = Effect.fn("FindMac.lookup")(function* (name: string) {
    const files = yield* store.artifact(name)
    const [file] = files
    if (!file) return undefined
    if (files.length !== 1 || file.expired || file.name !== name) {
      return yield* new MacError({ message: `Missing or ambiguous evidence for ${name}.` })
    }
    const run = yield* store.run(file.workflow_run.id)
    if (
      !trusted(run, repo, line, file.workflow_run.id) ||
      (run.event !== "push" && run.event !== "workflow_dispatch") ||
      (line === MacLine.EDGE && run.head_sha !== commit)
    ) {
      return yield* new MacError({ message: `Unexpected source of ${name}.` })
    }
    return file
  })
  const signed = yield* lookup(`mac-signed-${key}`)
  const receipt = yield* lookup(`mac-receipt-${key}`)
  if (receipt && !signed) return yield* new MacError({ message: "Cannot resume without the submitted ZIP." })
  return {
    action: receipt ? Action.RESUME : legacy ? Action.LEGACY : signed ? Action.RECOVER : Action.SUBMIT,
    candidateRun: legacy ? Recovery.candidateRun : "",
    candidateId: legacy ? Recovery.candidateId : "",
    candidateHash: legacy ? Recovery.candidateHash : "",
    submission: legacy ? Recovery.submission : "",
    signedRun: signed?.workflow_run.id ?? "",
    signedId: signed?.id ?? "",
    receiptRun: receipt?.workflow_run.id ?? "",
    receiptId: receipt?.id ?? ""
  }
})
