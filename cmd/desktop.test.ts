import { generateKeyPairSync, verify } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"

import { expect, it } from "@effect/vitest"
import { Effect, Redacted } from "effect"

import { DesktopFeed } from "./desktop"

const key = generateKeyPairSync("ed25519")
const secret = Redacted.make(key.privateKey.export({ type: "pkcs8", format: "pem" }).toString())
const pin = key.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex")
const commit = "0a12bcb9".repeat(8)
const file = (name: string) => ({ name, size: 5000, sha256: "aa".repeat(32) })
const stable = [file("Find3r-1.2.3-macos-arm64.zip"), file("Find3r-1.2.3-windows-x64.zip")]
const edge = [
  file("Find3r-Edge-1.2.3-edge.1-macos-arm64.zip"),
  file("Find3r-Edge-1.2.3-edge.1-windows-x64.zip"),
  file("find3r-edge-1.2.3-edge.1-linux-x64.tar.gz")
]

const input = (preview = false, files = preview ? edge : stable) => ({
  channel: preview ? "edge" : "main",
  version: preview ? "1.2.3-edge.1" : "1.2.3",
  commit,
  sequence: 41,
  windows: true,
  files,
  sums: files.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join(""),
  release: {
    tag_name: preview ? "edge-20261227-0a12bcb" : "v1.2.3",
    draft: false,
    prerelease: preview,
    assets: files.map(({ name, size, sha256 }) => ({ name, size, digest: `sha256:${sha256}`, state: "uploaded" }))
  }
})

it.effect("signs the exact public packages of the requested channel, including a Mac-only release", () =>
  Effect.gen(function* () {
    for (const build of [input(), input(true), { ...input(false, stable.slice(0, 1)), windows: false }]) {
      const { payload, signature } = yield* DesktopFeed(build, secret, pin)
      expect(verify(null, Buffer.from(payload), key.publicKey, Buffer.from(signature, "hex"))).toBe(true)
      expect(JSON.parse(payload)).toEqual({
        format: 1,
        channel: build.channel,
        commit,
        sequence: build.sequence,
        version: build.version,
        tag: build.release.tag_name,
        files: build.files
      })
      expect(payload).not.toContain("https")
    }
  })
)

it.effect("refuses to sign a draft, an incomplete or tampered package, or another build or channel", () =>
  Effect.gen(function* () {
    const build = input()
    const { release } = build
    const preview = input(true)
    for (const candidate of [
      { ...build, release: { ...release, draft: true } },
      { ...build, release: { ...release, prerelease: true } },
      { ...build, release: { ...release, tag_name: "v1.2.4" } },
      { ...preview, commit: "1".repeat(64) },
      { ...preview, version: "1.2.3" },
      { ...preview, channel: "main" },
      { ...build, version: "1.2.3/../macos-arm64" },
      { ...build, sequence: 0 },
      { ...build, commit: "f".repeat(40) },
      { ...build, sums: "" },
      { ...build, sums: build.sums + build.sums },
      { ...build, sums: build.sums.replace("aa", "bb") },
      { ...build, windows: false },
      input(false, stable.slice(1)),
      input(true, [...edge.slice(0, 2), file("find3r-edge-1.2.3-edge.1-linux-arm64.tar.gz")]),
      input(false, [...stable.slice(0, 1), ...stable.slice(0, 1)]),
      { ...build, release: { ...release, assets: [] } },
      { ...build, release: { ...release, assets: [...release.assets, ...release.assets] } },
      ...[{ size: 5001 }, { digest: null }, { state: "new" }].map((change) => ({
        ...build,
        release: { ...release, assets: release.assets.map((one) => ({ ...one, ...change })) }
      }))
    ]) {
      expect(yield* Effect.isFailure(DesktopFeed(candidate, secret, pin))).toBe(true)
    }
    expect(yield* Effect.isFailure(DesktopFeed(build, secret, "00".repeat(32)))).toBe(true)
    expect(yield* Effect.isFailure(DesktopFeed(build, Redacted.make("invalid"), pin))).toBe(true)
  })
)

it("binds discovery to a successful publish on the corresponding protected branch and keeps the key out of builds", () => {
  const workflow = (name: string) => readFileSync(`.github/workflows/${name}.yml`, "utf8")
  const gate = workflow("announce")
  const mapping = "DESKTOP_SIGNING_KEY: ${{ secrets.DESKTOP_SIGNING_KEY }}"
  for (const [name, job, channel] of [
    ["release", "publish", "main"],
    ["edge", "release", "edge"]
  ] as const) {
    if (channel === "edge" && !existsSync(".github/workflows/edge.yml")) continue
    const caller = workflow(name)
    const call = caller.split("\n  announce:\n")[1]?.split(/\n  [\w-]+:/)[0] ?? ""
    expect(call).toContain(`needs.${job}.result == 'success'`)
    expect(call).toContain(`github.ref == 'refs/heads/${channel}'`)
    expect(call).toContain("uses: ./.github/workflows/announce.yml")
    expect(call).toContain(`    secrets:\n      ${mapping}`)
    expect(caller.replace(mapping, "")).not.toMatch(/DESKTOP_SIGNING_KEY|secrets:\s*inherit/)
  }
  expect(gate).toContain("  workflow_call:\n    secrets:\n      DESKTOP_SIGNING_KEY: { required: true }")
  expect(gate).toContain("environment: desktop-${{ github.ref_name }}")
  expect(gate).toContain("github.event_name == 'push'")
  expect(gate).not.toContain("pull_request")
  expect(gate).toContain("github.event_name == 'workflow_dispatch'")
  expect(gate.match(/secrets\.DESKTOP_SIGNING_KEY/g)).toHaveLength(1)
  const signer = gate.split(/\n      - /).find((step) => step.includes("run: bun cmd/desktop.bun.ts"))
  expect(signer).toContain(`env:\n          ${mapping}`)
  expect(signer).not.toContain("GH_TOKEN")
  expect(gate).toContain("persist-credentials: false")
  expect(gate).not.toMatch(/mac-signed|mac-candidate|mac-receipt/)
  expect(gate.indexOf("name: Verify the public tag")).toBeGreaterThan(0)
  expect(gate.indexOf("secrets.DESKTOP_SIGNING_KEY")).toBeGreaterThan(gate.indexOf("name: Verify the public tag"))
  expect(gate.indexOf("name: Publish the signed document")).toBeGreaterThan(gate.indexOf("secrets.DESKTOP_SIGNING_KEY"))
})

it("embeds the first-parent position and release commit in every published window", () => {
  const workflow = (name: string) => readFileSync(`.github/workflows/${name}.yml`, "utf8")
  for (const file of ["build", "edge"]) {
    if (file === "edge" && !existsSync(".github/workflows/edge.yml")) continue
    for (const name of file === "edge" ? ["mac", "windows", "linux"] : ["mac", "windows"]) {
      const job =
        workflow(file)
          .split(`\n  ${name}:\n`)[1]
          ?.split(/\n  \w+:\n/)[0] ?? ""
      expect(job).toContain("fetch-depth: 0")
      const embed = `bash deploy/desktop-build.sh ${file === "edge" ? "edge" : "main"}`
      expect(job).toContain(embed)
      const check = `bash deploy/check-desktop.sh ${name}`
      expect(job).toContain(check)
      expect(job.indexOf(check)).toBeGreaterThan(job.indexOf(embed))
    }
  }
})
