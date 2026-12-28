import { EncodeKey } from "@/shared/dto/key.dto"

import { ShopFault, type Shop } from "./shop.bun"
import { Credential, NAS, Play, SettingOf, TWO, type Loose, type Stage } from "./twin.bun"

/**
 * A job against a provider that goes wrong at its request number N, for every N, over real sockets and real processes.
 * Whatever happens, each file is whole in at least one place, and in the end it is in exactly the right one.
 */
export const LossWay = { MOVE: "move", ACROSS: "across", RENAME: "rename", COPY: "copy" } as const
export type LossWay = (typeof LossWay)[keyof typeof LossWay]
/** `KILL` ends the service itself at that request. */
export const LossFault = { ...ShopFault, KILL: "kill" } as const
export type LossFault = (typeof LossFault)[keyof typeof LossFault]

const jobId = "00000000-0000-4000-8000-000000000001"
const text = { "a/": "", "a/1.txt": "first", "a/2.txt": "second", "b.txt": "third" }
const seed = (shop: Shop, other: Shop) => {
  for (const [key, one] of Object.entries(text)) shop.put("photo", key, one)
  other.put("photo", "own.txt", "theirs")
}
const at = (prefix: string, remoteId = NAS) => ({ remoteId, bucket: "photo", prefix })
const source = { remoteId: NAS, bucket: "photo", selection: { _tag: "Pick", key: ["a/", "b.txt"].map(EncodeKey) } }
const request = {
  move: { _tag: "Move", source, target: at("to/") },
  across: { _tag: "Move", source, target: at("to/", TWO) },
  rename: { _tag: "Rename", source: { remoteId: NAS, bucket: "photo", key: "a/" }, name: "to" },
  copy: { _tag: "Copy", source, target: at("to/") }
} as const

/** What must be there when the job has succeeded: this server's objects, then the other's. */
const goal = {
  move: [["to/a/1.txt=first", "to/a/2.txt=second", "to/a/=", "to/b.txt=third"], ["own.txt=theirs"]],
  across: [[], ["own.txt=theirs", "to/a/1.txt=first", "to/a/2.txt=second", "to/a/=", "to/b.txt=third"]],
  rename: [["b.txt=third", "to/1.txt=first", "to/2.txt=second", "to/="], ["own.txt=theirs"]],
  copy: [
    [
      "a/1.txt=first",
      "a/2.txt=second",
      "a/=",
      "b.txt=third",
      "to/a/1.txt=first",
      "to/a/2.txt=second",
      "to/a/=",
      "to/b.txt=third"
    ],
    ["own.txt=theirs"]
  ]
} as const

/** Every text that is nowhere any more. */
const lost = (shop: Shop, other: Shop) => {
  const all = [...shop.content("photo"), ...other.content("photo")].map((one) => one.slice(one.indexOf("=") + 1))
  return Object.values(text).filter((one) => !all.includes(one))
}

/** Every copy is there, and besides them exactly those originals that the report says were kept, for this one reason. */
const isKept = (way: LossWay, shop: Shop, other: Shop, report: Loose[]) => {
  const [here, there] = goal[way].map((all) => new Set<string>(all))
  const [own, far] = [shop.content("photo"), other.content("photo")]
  const rest = own.filter((one) => !here?.has(one))
  const kept = report.map(({ detail, name, outcome }) =>
    outcome === "source-kept" && detail === "The copy has changed since it was verified, so the original stays."
      ? Object.entries(text)
          .find(([key]) => key === name)
          ?.join("=")
      : undefined
  )
  return (
    kept.length > 0 &&
    own.length === rest.length + (here?.size ?? 0) &&
    JSON.stringify(rest) === JSON.stringify(kept.toSorted()) &&
    JSON.stringify(far) === JSON.stringify([...(there ?? [])])
  )
}

export interface Loss {
  /** How many requests the job made in all. */
  readonly count: number
  readonly problem: string | undefined
  readonly state: string
}

/** Plays a job whose request number `after`, counted from its start, goes wrong, and carries it on until it ends. */
export const PlayLoss = async (
  command: ReadonlyArray<string>,
  way: LossWay,
  fault: LossFault | undefined,
  after: number
): Promise<Loss> => {
  const job = { on: false, count: 0, struck: false }
  let kill = async () => {}
  let out: Loss = { count: 0, problem: "It did not end.", state: "" }
  const strike = () => {
    if (!job.on) return undefined
    const own = job.count++
    if (own !== after || fault === undefined) return undefined
    job.struck = true
    if (fault !== LossFault.KILL) return fault
    void kill()
    return ShopFault.SILENT
  }
  await Play(
    command,
    async (stage: Stage) => {
      const { ask, other, shop } = stage
      await ask("RemoteSave", { setting: SettingOf(NAS, shop.endpoint), credential: Credential })
      await ask("RemoteSave", { setting: SettingOf(TWO, other.endpoint), credential: Credential })
      const plan = await ask("JobPlan", { jobId, request: request[way] })
      const count = plan.stream.at(-1)?.plan?.count
      let restarted: Promise<unknown> | undefined
      kill = async () => {
        restarted = stage.again(command, true)
        await restarted
      }
      job.on = true
      await ask("JobStart", { jobId, count, conflict: "ask" })
      let state = ""
      let report: Loose[] = []
      const end = fault === LossFault.LATE ? 2 : 6
      for (let round = 1; round <= end; round++) {
        const { stream } = await ask("JobWatch", { jobId }, ({ state }) => state === "waiting")
        await restarted
        restarted = undefined
        const gone = lost(shop, other)
        if (gone.length > 0) {
          out = { count: job.count, problem: `Lost: ${gone.join(", ")}`, state }
          return
        }
        const last = (await ask("JobList")).exit.value?.[0]
        state = last?.state ?? stream.at(-1)?.state ?? "none"
        report = (await ask("JobReport", { jobId, offset: 0 })).exit.value?.item ?? []
        // Another run would change what is judged below.
        if (state === "succeeded" || state === "waiting" || round === end) break
        // A plan that was never started is not in the list.
        await (last ? ask("JobResume", { jobId }) : ask("JobStart", { jobId, count, conflict: "ask" }))
      }
      const detail = JSON.stringify(report)
      await Promise.all([shop.rest(), other.rest()])
      const gone = lost(shop, other)
      if (gone.length > 0) {
        out = { count: job.count, problem: `Lost later: ${gone.join(", ")}`, state }
        return
      }
      // Nobody knows when it lands, so the name stays reserved for an hour, and the job says so.
      if (state === "failed" && fault === LossFault.LATE && /may still/.test(detail)) {
        out = { count: job.count, problem: undefined, state: "reserved" }
        return
      }
      // On a slow computer it lands between the look at the copy and the delete of its original, which then stays.
      if (state === "failed" && fault === LossFault.LATE && job.struck && isKept(way, shop, other, report)) {
        out = { count: job.count, problem: undefined, state: "kept" }
        return
      }
      const wanted = JSON.stringify(goal[way])
      const found = JSON.stringify([shop.content("photo"), other.content("photo")])
      const problem =
        state !== "succeeded"
          ? `It ended ${state}: ${detail}`
          : found !== wanted
            ? `Found ${found}, wanted ${wanted}`
            : undefined
      out = {
        count: job.count,
        problem: problem ?? (fault !== undefined && !job.struck ? "Nothing went wrong." : undefined),
        state
      }
    },
    { seed, fault: strike, otherFault: strike }
  )
  return out
}
