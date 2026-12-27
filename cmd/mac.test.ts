import { spawnSync } from "node:child_process"

import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { FindMac, MacStore, type MacRun } from "./mac"

const stable = "1e8d35c00e7978454c5ea8d00e76101fcbe88987b9f00fa23636a837967a50f3"
const repo = "specialnormal/Find3r"
const original = {
  id: 51978520830,
  run_attempt: 2,
  head_branch: "main",
  head_sha: stable,
  event: "push",
  path: ".github/workflows/release.yml",
  repository: { full_name: repo },
  head_repository: { full_name: repo }
}

it.effect("recovers the v0.8.1 candidate and Apple's existing request when the release plan runs on a newer main", () =>
  Effect.gen(function* () {
    const store = Layer.succeed(
      MacStore,
      MacStore.of({ run: () => Effect.succeed(original), artifact: () => Effect.succeed([]) })
    )
    const plan = yield* FindMac(repo, "main", stable).pipe(Effect.provide(store))
    expect(plan).toMatchObject({
      candidateRun: 51978520830,
      candidateId: 17924748974,
      candidateHash: "0595ab47a36da499236c814154d68b908db12366e14995f71e3b8c402196afb0",
      submission: "3a494742-d34d-4f4f-93d5-d724cfcae0c3"
    })
    expect(plan.action).toBe("legacy")
  })
)

it.effect("stops if a later attempt or another source could have replaced the old submission", () =>
  Effect.gen(function* () {
    for (const change of [
      { id: 52 },
      { run_attempt: 3 },
      { head_sha: "c".repeat(64) },
      { event: "pull_request" },
      { event: "workflow_dispatch" },
      { path: ".github/workflows/ci.yml" },
      { head_branch: "edge" },
      { repository: { full_name: "other/project" } },
      { head_repository: { full_name: "fork/Find3r" } }
    ]) {
      const run = (): Effect.Effect<MacRun> => Effect.succeed({ ...original, ...change })
      const error = yield* FindMac(repo, "main", stable).pipe(
        Effect.provideService(MacStore, MacStore.of({ run, artifact: () => Effect.succeed([]) })),
        Effect.flip
      )
      expect(error._tag).toBe("MacError")
    }
  })
)

const next = "c".repeat(64)
const checkpoint = (name: string, id: number, run = 42) => ({
  name,
  id,
  expired: false,
  workflow_run: { id: run }
})

it.effect("reuses the immutable signed ZIP and receipt of this target even on a later release workflow", () =>
  Effect.gen(function* () {
    for (const line of ["main", "edge"] as const) {
      const record = [
        checkpoint(`mac-signed-${line}-${next}`, 13),
        checkpoint(`mac-receipt-${line}-${next}`, 14),
        checkpoint(`mac-signed-${line}-${stable}`, 15)
      ]
      const store = MacStore.of({
        artifact: (name) => Effect.succeed(record.filter((item) => item.name === name)),
        run: (id) =>
          Effect.succeed({
            ...original,
            id,
            head_branch: line,
            head_sha: line === "edge" ? next : "a".repeat(64),
            event: "workflow_dispatch",
            path: line === "edge" ? ".github/workflows/edge.yml" : original.path
          })
      })
      const plan = yield* FindMac(repo, line, next).pipe(Effect.provideService(MacStore, store))
      expect(plan).toMatchObject({ signedRun: 42, signedId: 13, receiptRun: 42, receiptId: 14 })
      expect(plan.action).toBe("resume")
    }
  })
)

it.effect("blocks expired, ambiguous or foreign checkpoints and a receipt without its signed ZIP", () =>
  Effect.gen(function* () {
    const signed = checkpoint(`mac-signed-edge-${next}`, 13)
    const receipt = checkpoint(`mac-receipt-edge-${next}`, 14)
    const source = { ...original, id: 42, head_branch: "edge", head_sha: next, path: ".github/workflows/edge.yml" }
    for (const { record, run } of [
      { record: [signed, signed], run: source },
      { record: [receipt], run: source },
      { record: [{ ...signed, expired: true }], run: source },
      { record: [signed, { ...receipt, expired: true }], run: source },
      { record: [signed], run: { ...source, event: "pull_request" } },
      { record: [signed], run: { ...source, head_sha: stable } },
      { record: [signed], run: { ...source, head_branch: "main" } },
      { record: [signed], run: { ...source, head_repository: { full_name: "fork/Find3r" } } }
    ]) {
      const store = MacStore.of({
        artifact: (name) => Effect.succeed(record.filter((item) => item.name === name)),
        run: () => Effect.succeed(run)
      })
      const error = yield* FindMac(repo, "edge", next).pipe(Effect.provideService(MacStore, store), Effect.flip)
      expect(error._tag).toBe("MacError")
    }
  })
)

it.effect("only permits first submission without an existing signed ZIP", () =>
  Effect.gen(function* () {
    for (const signed of [true, false]) {
      const store = MacStore.of({
        artifact: (name) => Effect.succeed(signed && name === `mac-signed-main-${next}` ? [checkpoint(name, 13)] : []),
        run: (id) => Effect.succeed({ ...original, id })
      })
      const plan = yield* FindMac(repo, "main", next).pipe(Effect.provideService(MacStore, store))
      expect(plan.action).toBe(signed ? "recover" : "submit")
    }
  })
)

const invoke = (mode: string, env: Readonly<Record<string, string>>) =>
  Effect.sync(() => spawnSync("bash", ["deploy/notarize.sh", mode], { encoding: "utf8", env, timeout: 10_000 }))

it.effect("refuses to sign a release without the Apple identity, even on a release branch", () =>
  Effect.gen(function* () {
    for (const branch of ["main", "edge"]) {
      const run = yield* invoke("sign", { GITHUB_REF: `refs/heads/${branch}`, APPLE_TEAM_ID: "TESTTEAM11" })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain("APPLE_CERTIFICATE")
    }
  })
)

// Model a stapled archive on the credential-free Mac. A working helper alone cannot prove a restart.
const verify = (branch: "main" | "edge", answer: string, exit = 0) =>
  Effect.sync(() =>
    spawnSync(
      "bash",
      [
        "-c",
        `
        set -eu
        mkdir -p .eval/mac
        work=$(mktemp -d "$PWD/.eval/mac/verify.XXXXXXXX")
        trap 'rm -rf "$work"' EXIT
        mkdir -p "$work/deploy" "$work/.build/stapled"
        cp deploy/notarize.sh "$work/deploy"
        cd "$work"
        echo 'exit 0' >deploy/check-mac.sh
        printf signed >".build/stapled/$PRODUCT-$LABEL-macos-arm64.zip"
        plutil() { if [[ $2 == version ]]; then echo 1.2.3; else echo "$LABEL"; fi; }
        xcrun() { :; }
        spctl() { :; }
        syspolicy_check() { :; }
        ditto() {
          bin="$4/$PRODUCT.app/Contents/MacOS"
          mkdir -p "$bin" app/desktop/frame
          touch app/desktop/frame/app-status.in.ndjson
          printf '%s\\n' '#!/bin/bash' 'echo "$HELPER"' >"$bin/find3r-service"
          printf '%s\\n' '#!/bin/bash' \\
            '[[ $1 == --check-runner && $FIND3R_REPORT == false && $FIND3R_UPDATE_CHECK == false ]] || exit 2' \\
            'echo "$ANSWER"' 'exit "$STATUS"' >"$bin/Find3r"
          chmod +x "$bin"/*
        }
        set +e
        (source deploy/notarize.sh verify)
        status=$?
        if [[ -d .build/verified ]]; then echo promoted; fi
        exit "$status"
      `,
        "deploy/notarize.sh"
      ],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          GITHUB_REF: `refs/heads/${branch}`,
          APPLE_TEAM_ID: "TESTTEAM11",
          MAC_TARGET: next,
          MAC_SEQUENCE: "24",
          PRODUCT: branch === "edge" ? "Find3r-Edge" : "Find3r",
          LABEL: branch === "edge" ? "1.2.3-edge.1" : "1.2.3",
          HELPER: '{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","version":"1.2.3"}}',
          ANSWER: answer,
          STATUS: String(exit)
        }
      }
    )
  )

it.effect("publishes only when the signed Mac installer starts and identifies the exact build", () =>
  Effect.gen(function* () {
    const main = { channel: "main", target: "Mac", version: "1.2.3", commit: next, sequence: 24 }
    const edge = { ...main, channel: "edge", version: "1.2.3-edge.1" }
    for (const build of [main, edge]) {
      const branch = build.channel === "edge" ? "edge" : "main"
      const result = yield* verify(branch, JSON.stringify(build))
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain("promoted")
    }
    const wrong = [
      { channel: "edge" },
      { target: "Windows" },
      { version: "1.2.2" },
      { commit: stable },
      { sequence: 23 }
    ]
    for (const answer of [
      "",
      "invalid",
      `{}\n${JSON.stringify(main)}`,
      ...wrong.map((change) => JSON.stringify({ ...main, ...change }))
    ]) {
      const refused = yield* verify("main", answer)
      expect(refused.status).not.toBe(0)
      expect(refused.stdout).not.toContain("promoted")
    }
    const failed = yield* verify("edge", JSON.stringify(edge), 1)
    expect(failed.status).not.toBe(0)
    expect(failed.stdout).not.toContain("promoted")
  })
)

// Run each release step in a fresh shell. Only the Apple tools are stand-ins.
const uuid = "b5e4ee66-41d9-404b-91c6-156e5a663418"
const hash = "4a3cdfae6f291c8f544daea5b72905cf9e74c1ed427d831ad0d7ca00c73c794d"
const filename = `Find3r-${next}-${hash}.zip`
const accepted = { id: uuid, status: "Accepted" }
const ticket = {
  jobId: uuid,
  status: "Accepted",
  sha256: hash,
  archiveFilename: filename,
  ticketContents: ["a", "b"].map((letter) => ({ arch: "arm64", cdhash: letter.repeat(40) }))
}
const notary = (steps: string, env: Readonly<Record<string, string>> = {}) =>
  Effect.sync(() =>
    spawnSync(
      "bash",
      [
        "-c",
        `
        set -eu
        script="$PWD/deploy/staple-mac.sh"
        mkdir -p .eval/mac
        work=$(mktemp -d "$PWD/.eval/mac/notary.XXXXXXXX")
        trap 'rm -rf "$work"' EXIT
        cd "$work"
        mkdir -p .build/signed
        printf signed >.build/signed/Find3r.zip
        codesign() {
          case "$2" in
            Find3r.app) echo "CDHash=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" ;;
            Find3r.app/Contents/MacOS/find3r-service) echo "CDHash=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" ;;
            *) return 1 ;;
          esac
        }
        xcrun() {
          echo "$1 $2 $3" >&2
          case "$1 $2" in
            "notarytool log") printf %s "$LOG" >"$4" ;;
            "notarytool info") echo "$INFO"; return "$AUTH" ;;
            "notarytool wait") return "$WAIT" ;;
            "stapler staple") return 0 ;;
            "notarytool history") echo "$HISTORY"; return "$AUTH" ;;
            "notarytool submit")
              [[ " $* " == *" --no-wait "* && -f $3 ]] || return 5
              echo "$SUBMITTED"; return "$SEND" ;;
            *) return 2 ;;
          esac
        }
        step() { (source "$script" "$1" Find3r.app); }
        ${steps}
      `
      ],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          MAC_TARGET: next,
          MAC_PLAN_ATTEMPT: "1",
          GITHUB_RUN_ATTEMPT: "1",
          MAC_SIGNED_ID: "37",
          APPLE_TEAM_ID: "TESTTEAM11",
          APPLE_ID: "test",
          APPLE_APP_PASSWORD: "test",
          HISTORY: JSON.stringify({ history: [] }),
          AUTH: "0",
          SUBMITTED: JSON.stringify({ id: uuid }),
          SEND: "0",
          RECEIPT: JSON.stringify({ id: uuid, sha256: hash, artifact: "37" }),
          INFO: JSON.stringify(accepted),
          LOG: JSON.stringify(ticket),
          WAIT: "0",
          ...env
        }
      }
    )
  )

it.effect("checks the account before saving intent and saves the signed artifact and UUID before any wait", () =>
  Effect.gen(function* () {
    const run = yield* notary("step preflight; step submit; cat .build/receipt.json")
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain(uuid)
    expect(run.stdout).toContain('"artifact":"37"')
    expect(run.stderr).toContain("notarytool submit")
    expect(run.stderr).not.toContain("notarytool wait")
    for (const env of [{ AUTH: "1" }, { HISTORY: "bad JSON" }]) {
      const denied = yield* notary("step preflight; step submit", env)
      expect(denied.status).not.toBe(0)
      expect(denied.stderr).not.toContain("notarytool submit")
    }
  })
)

it.effect("refuses to upload from a stale plan or when Apple's history already names this release commit", () =>
  Effect.gen(function* () {
    const alreadySent = { id: uuid, name: filename.replace(hash, "1".repeat(64)) }
    for (const env of [
      { GITHUB_RUN_ATTEMPT: "2", MAC_PLAN_ATTEMPT: "1" },
      { HISTORY: JSON.stringify({ history: [alreadySent] }) }
    ]) {
      const run = yield* notary("step preflight; step submit", env)
      expect(run.status).not.toBe(0)
      expect(run.stderr).not.toContain("notarytool submit")
    }
  })
)

it.effect("recovers a lost reply from one exact history match without ever submitting the artifact again", () =>
  Effect.gen(function* () {
    const match = { id: uuid, name: filename }
    for (const history of [[], [match, match], [{ ...match, name: "Find3r.zip" }], [{ ...match, id: "invalid" }]]) {
      const run = yield* notary("step recover", { HISTORY: JSON.stringify({ history }) })
      expect(run.status).not.toBe(0)
      expect(run.stderr).not.toContain("notarytool submit")
    }
    const run = yield* notary("step recover; cat .build/receipt.json", {
      HISTORY: JSON.stringify({ history: [match] })
    })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain(uuid)
    expect(run.stderr).not.toContain("notarytool submit")
  })
)

const check = 'printf %s "$RECEIPT" >.build/receipt.json; step staple'
it.effect("stops before stapling on rejection, pending review, a missing answer or a failed request", () =>
  Effect.gen(function* () {
    for (const env of [
      { INFO: JSON.stringify({ id: uuid, status: "Invalid" }) },
      { INFO: JSON.stringify({ id: uuid, status: "In Progress" }), WAIT: "124" },
      { INFO: JSON.stringify({ id: uuid, status: "In Progress" }) },
      { INFO: JSON.stringify({ id: "wrong", status: "Accepted" }) },
      { INFO: "" },
      { AUTH: "1" }
    ]) {
      const run = yield* notary(check, env)
      expect(run.status).not.toBe(0)
      expect(run.stderr).not.toMatch(/stapler staple|notarytool submit/)
    }
    const run = yield* notary(check)
    expect(run.status, run.stderr).toBe(0)
    expect(run.stderr).toContain(`notarytool info ${uuid}`)
    expect(run.stderr).toContain("stapler staple Find3r.app")
    expect(run.stderr).not.toContain("notarytool submit")
  })
)

it.effect("requires the same signed artifact, Apple request, submitted bytes and both ARM code hashes", () =>
  Effect.gen(function* () {
    for (const env of [
      { MAC_SIGNED_ID: "38" },
      { RECEIPT: "bad" },
      { LOG: JSON.stringify({ ...ticket, status: "Invalid" }) },
      { LOG: JSON.stringify({ ...ticket, jobId: "different" }) },
      { LOG: JSON.stringify({ ...ticket, sha256: "f".repeat(64) }) },
      { LOG: JSON.stringify({ ...ticket, archiveFilename: "wrong.zip" }) },
      { LOG: JSON.stringify({ ...ticket, ticketContents: ticket.ticketContents.slice(1) }) },
      { LOG: JSON.stringify({ ...ticket, ticketContents: ticket.ticketContents.slice(0, 1) }) },
      {
        LOG: JSON.stringify({
          ...ticket,
          ticketContents: ticket.ticketContents.map((item) => ({ ...item, arch: "x86_64" }))
        })
      }
    ]) {
      const run = yield* notary(check, env)
      expect(run.status, JSON.stringify(env)).not.toBe(0)
      expect(run.stderr).not.toContain("stapler staple")
    }
  })
)

it.effect("checks the old UUID before recovery and requires its original log to cover both re-signed programs", () =>
  Effect.gen(function* () {
    const log = { ...ticket, archiveFilename: "submission.zip", sha256: "2".repeat(64) }
    const env = { MAC_SUBMISSION: uuid, LOG: JSON.stringify(log) }
    const resume = "step preflight; step legacy; step staple"
    const run = yield* notary(resume, env)
    expect(run.status, run.stderr).toBe(0)
    expect(run.stderr).toMatch(/^notarytool info /)
    expect(run.stderr).toContain("stapler staple")
    expect(run.stderr).not.toMatch(/notarytool (history|submit)/)
    for (const change of [
      { INFO: JSON.stringify({ ...accepted, id: "wrong" }) },
      { LOG: JSON.stringify({ ...log, ticketContents: [] }) },
      { MAC_SUBMISSION: "invalid" }
    ]) {
      const invalid = yield* notary(resume, { ...env, ...change })
      expect(invalid.status).not.toBe(0)
      expect(invalid.stderr).not.toMatch(/notarytool submit|stapler staple/)
    }
    const wrong = yield* notary("step preflight; step submit", env)
    expect(wrong.status).not.toBe(0)
    expect(wrong.stderr).not.toContain("notarytool submit")
  })
)
