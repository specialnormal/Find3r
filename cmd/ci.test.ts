import { existsSync, readdirSync, readFileSync } from "node:fs"
import { posix } from "node:path"

import { expect, it } from "@effect/vitest"
import { createCoverageMap } from "@vitest/istanbul-lib-coverage"
import { Effect } from "effect"

import {
  BuildImportGraph,
  CheckEdgeVersion,
  CheckVersionChange,
  CiError,
  IsReleaseInput,
  IsSemverAbove,
  NeedsVersionTrial,
  PlanJob,
  PlanScope,
  ShardFile,
  TraceImport,
  VerifyCoverageMap,
  VerifyShardUnion
} from "./ci"

const readRepoFile = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined)

const walkFiles = (folder: string): ReadonlyArray<string> => {
  if (!existsSync(folder)) return []
  const out: string[] = []
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const full = posix.join(folder, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

/** The text of one job of a workflow. */
const jobOf = (workflow: string, name: string) =>
  new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z]+:\\n|$)`).exec(
    readFileSync(`.github/workflows/${workflow}.yml`, "utf8")
  )?.[1] ?? ""

const buildRepoGraph = () => BuildImportGraph(readRepoFile)

const allSlow = { test: true, smoke: true, server: true, mac: true, windows: true }
const noSlow = { test: false, smoke: false, server: false, mac: false, windows: false }

it("skips slow jobs only for plain prose docs and changesets when main's Gate is verified", () => {
  const graph = buildRepoGraph()
  expect(
    PlanScope({
      changed: [
        "README.md",
        "RULES.md",
        "PROJECT.md",
        "AGENTS.md",
        "CLAUDE.md",
        "CHANGELOG.md",
        "docs/screenshot/column.png",
        "plan/spec/finder/spec.md",
        ".agents/skills/tdd/SKILL.md",
        ".claude/skills/foo.md",
        ".changeset/fix-something.md",
        "app/desktop/gpui/README.md",
        "app/desktop/gpui/RULES.md"
      ],
      baseVerified: true,
      graph
    })
  ).toEqual(noSlow)
})

it("runs every slow job when main's base commit has no verified Gate", () => {
  const graph = buildRepoGraph()
  expect(PlanScope({ changed: ["README.md"], baseVerified: false, graph })).toEqual(allSlow)
  expect(PlanScope({ changed: ["app/web/main.ts"], baseVerified: false, graph })).toEqual(allSlow)
})

it("runs everything for empty diff, workflows, .gitignore, manifests, code/config under docs/plan, or unknown paths", () => {
  const graph = buildRepoGraph()
  for (const path of [
    ".github/workflows/ci.yml",
    ".github/actions/prepare/action.yml",
    ".gitignore",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "LICENSE",
    "cmd/release.ts",
    "cmd/ci.ts",
    "docs/example.json",
    "docs/config.yaml",
    "plan/sample.ts",
    "unknown-file.txt",
    "brand-new-folder/a.ts"
  ]) {
    expect(PlanScope({ changed: [path], baseVerified: true, graph }), path).toEqual(allSlow)
  }
  expect(PlanScope({ changed: [], baseVerified: true, graph })).toEqual(allSlow)
})

it("derives cmd/fence.ts as affecting smoke via cmd/origin.bun.ts and deploy/notice as affecting unit tests", () => {
  const graph = buildRepoGraph()
  expect(PlanScope({ changed: ["cmd/fence.ts"], baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: false,
    windows: false
  })
  expect(PlanScope({ changed: ["deploy/notice/crate/lyon.txt"], baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: true,
    windows: true
  })
  expect(PlanScope({ changed: ["deploy/notice/bun-1.5.0.txt"], baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: true,
    mac: true,
    windows: true
  })
})

it("skips both desktop jobs for web/client/api changes and skips server/smoke for Rust-only changes", () => {
  const graph = buildRepoGraph()
  expect(
    PlanScope({
      changed: ["app/web/main.ts", "client/usecase/finder.usecase.ts", "app/api/main.bun.ts"],
      baseVerified: true,
      graph
    })
  ).toEqual({ test: true, smoke: true, server: true, mac: false, windows: false })

  expect(
    PlanScope({
      changed: ["app/desktop/gpui/src/finder.rs", "app/desktop/gpui/Cargo.toml", ".cargo/config.toml"],
      baseVerified: true,
      graph
    })
  ).toEqual({ test: false, smoke: false, server: false, mac: true, windows: true })
})

it("runs a desktop job alone for the packaging of that system", () => {
  const graph = buildRepoGraph()
  for (const path of [
    "deploy/gpui.sh",
    "deploy/mac.sh",
    "deploy/check-mac.sh",
    "deploy/notarize.sh",
    "deploy/staple-mac.sh"
  ]) {
    expect(PlanScope({ changed: [path], baseVerified: true, graph }), path).toEqual({ ...noSlow, mac: true })
  }
  expect(PlanScope({ changed: ["deploy/window.ps1"], baseVerified: true, graph })).toEqual({ ...noSlow, windows: true })
  for (const path of ["cmd/windows.ts", "cmd/windows.bun.ts", "cmd/icon.ts", "cmd/icon.bun.ts", "deploy/icon.ico"]) {
    expect(PlanScope({ changed: [path], baseVerified: true, graph }), path).toMatchObject({ windows: true, mac: false })
  }
  // A test compares the picture with the one that the Windows icon and the page's were made from.
  expect(PlanScope({ changed: ["deploy/icon.png"], baseVerified: true, graph })).toMatchObject({
    test: true,
    mac: true
  })
})

it("runs the live suites on Windows too when they change", () => {
  const graph = buildRepoGraph()
  for (const path of [
    "vitest.live.config.ts",
    "cmd/gift.bun.test.ts",
    "cmd/stop.bun.test.ts",
    "server/adapter/disk.suite.adapter.ts"
  ]) {
    expect(PlanScope({ changed: [path], baseVerified: true, graph }), path).toEqual({
      test: true,
      smoke: true,
      server: false,
      mac: false,
      windows: true
    })
  }
})

it("runs every job for release inputs, but no unreleased Windows app can hold up a version pull request", () => {
  const graph = buildRepoGraph()
  const plan = (changed: ReadonlyArray<string>, versionPull: boolean, windowsArchive: boolean) =>
    PlanJob({ changed, baseVerified: true, graph, versionPull, windowsArchive })
  const bump = ["package.json", "CHANGELOG.md", ".changeset/a.md"]
  expect(plan(["README.md"], false, false)).toEqual({ ...noSlow, collect: false })
  expect(plan(["deploy/window.ps1"], false, false)).toEqual({ ...allSlow, collect: true })
  expect(plan(["cmd/ci.ts"], false, true)).toEqual({ ...allSlow, collect: true })
  expect(plan(bump, true, false)).toEqual({ ...allSlow, windows: false, collect: true })
  expect(plan(bump, true, true)).toEqual({ ...allSlow, collect: true })
})

it("has both apps judged when the parity check or what it plays changes", () => {
  const graph = buildRepoGraph()
  const parity = [...walkFiles("cmd").filter((path) => path.startsWith("cmd/parity")), ...walkFiles("app/parity")]
  expect(parity).toEqual(
    expect.arrayContaining(["cmd/parity-check.bun.ts", "cmd/parity-web.test.ts", "app/parity/scenario.json"])
  )
  for (const path of [...parity, "app/parity/new.json"]) {
    expect(PlanScope({ changed: [path], baseVerified: true, graph }), path).toEqual({
      test: true,
      smoke: false,
      server: false,
      mac: true,
      windows: true
    })
  }
})

it("judges each half of the parity check in the job that can play it", () => {
  const job = (name: string) => jobOf("build", name)
  expect(job("test")).toContain("run: bun run check:parity web")
  expect(job("mac")).toMatch(/- run: cargo test .*\n\s+- run: bun run check:parity mac\n/)
  expect(job("windows")).toContain("bun run check:parity windows")
})

it("passes every planned job on to the build and to Gate", () => {
  const [plan, build, gate] = [jobOf("ci", "plan"), jobOf("ci", "build"), jobOf("ci", "gate")]
  for (const name of [...Object.keys(allSlow), "collect", "trial_version", "windows_archive"]) {
    expect(plan, name).toContain(`${name}: \${{ steps.plan.outputs.${name} }}`)
    expect(build, name).toContain(`${name}: \${{ needs.plan.outputs.${name} == 'true' }}`)
  }
  for (const name of [...Object.keys(allSlow), "collect"]) {
    expect(build, name).toContain(`needs.plan.outputs.${name} == 'true' ${name === "collect" ? "" : "||"}`.trim())
    expect(gate, name).toContain(`RUN_${name.toUpperCase()}: \${{ needs.plan.outputs.${name} }}`)
    expect(gate, name).toMatch(new RegExp(`for name in .*RUN_${name.toUpperCase()}\\b`))
  }
  // It only says what a build is for. Counted as a job, it would make Gate wait for one that nobody asked for.
  expect(gate).not.toContain("WINDOWS_ARCHIVE")
})

it("plays every Windows check whatever failed before it, and excuses none", () => {
  const job = jobOf("build", "windows")
  // GitHub fails a job for any failed step, unless the step is excused.
  expect(job).not.toContain("continue-on-error")
  // Named like this, bash runs with pipefail. Without it `tee` would hide a failure.
  expect(readFileSync(".github/workflows/build.yml", "utf8")).toContain("defaults:\n  run:\n    shell: bash\n")
  const step = job.split(/\n {6}- /).slice(1)
  const stepOf = (text: string) => step.find((one) => one.includes(text)) ?? ""
  /** Each check, and the step without which it could only fail for a reason that is not its own. */
  const need = {
    "bun run test:live": "prepare",
    "cargo fmt --check": "rust",
    "cargo clippy": "rust",
    "cargo test": "rust",
    "bun run check:parity windows": "rust",
    "bun run build:windows": "rust",
    "bun run pack:windows": "build",
    "bun run smoke:windows": "build",
    "bun run scene:windows": "build",
    "bun run update:windows": "build"
  } as const
  for (const [command, id] of Object.entries(need)) {
    expect(job).toContain(`id: ${id}\n`)
    expect(stepOf(command), command).toContain(`if: \${{ !cancelled() && steps.${id}.outcome == 'success' }}`)
    expect(stepOf(command), command).toMatch(/timeout-minutes: \d+/)
    // The id puts its result into step.json, which lies beside its log.
    const log = /^ {8}id: (\w+)$/m.exec(stepOf(command))?.[1]
    expect(stepOf(command).split("\n"), command).toContainEqual(
      expect.stringMatching(new RegExp(`^ {8}run: ${command}.* 2>&1 \\| tee \\.eval/windows/log/${log}\\.log$`))
    )
  }
  expect(stepOf("name: windows-picture")).toMatch(/^if: always\(\)/)
  // What goes into a release still needs every step before it.
  expect(stepOf("archive-windows")).not.toMatch(/always\(\)|cancelled\(\)|failure\(\)/)
})

it("lets nothing that makes a release build what only a test may have", () => {
  const maker = [...walkFiles("deploy"), ...walkFiles(".github"), ...walkFiles("cmd")].filter(
    (path) =>
      /\.(?:sh|yml|ts)$/.test(path) &&
      !path.endsWith(".test.ts") &&
      /--(?:all-)?features/.test(readRepoFile(path) ?? "")
  )
  expect(maker).toEqual(["deploy/drive.sh", "cmd/windows-update.bun.ts"])
  const app = jobOf("build", "windows")
  expect(app).not.toMatch(/features|FIND3R_TRIAL/)
})

it("fills the Windows cache without running anything else, and only from main", () => {
  const cache = readFileSync(".github/workflows/cache.yml", "utf8")
  expect(cache).toContain("if: github.ref == 'refs/heads/main'")
  expect(cache).toContain("uses: ./.github/workflows/build.yml")
  expect(jobOf("cache", "windows")).toContain("actions: read")
  const call = readFileSync(".github/workflows/build.yml", "utf8").split("\npermissions:")[0] ?? ""
  const input = [...call.matchAll(/^ {6}(\w+):\n.*\n {8}type: boolean/gm)].map(([, name = ""]) => name)
  expect(input).toEqual(expect.arrayContaining(Object.keys(allSlow)))
  // Named one by one, because most of them are on when nobody says anything.
  for (const name of input) expect(cache).toContain(`${name}: ${name === "windows" || name === "save_cache"}\n`)
  // The cache belongs to these files, by the key in build.yml.
  const key = /hashFiles\(([^)]+)\)/.exec(jobOf("build", "windows"))?.[1] ?? ""
  for (const [, path = ""] of key.matchAll(/'([^']+)'/g)) expect(cache).toContain(`- ${path}\n`)
})

it("runs the live suites for whatever they import", () => {
  const graph = buildRepoGraph()
  const every = walkFiles("cmd").filter((path) => path.endsWith(".bun.test.ts") && path !== "cmd/stop.bun.test.ts")
  // Those of the service of Edge belong to edge.yml, which runs them for every pull request to its branch.
  const judge = readFileSync("cmd/edge.bun.ts", "utf8")
  const edge = every.filter((path) => readFileSync(path, "utf8").includes("FIND3R_EDGE"))
  const suite = every.filter((path) => !edge.includes(path))
  for (const path of edge) expect(judge).toContain(`"${path}"`)
  expect(readFileSync(".github/workflows/edge.yml", "utf8")).toMatch(/pull_request:\n {4}branches: \[edge\]\n/)
  expect(suite.length).toBeGreaterThan(3)
  for (const path of TraceImport(suite, readRepoFile)) {
    const scope = PlanScope({ changed: [path], baseVerified: true, graph })
    expect([scope.smoke, scope.windows], path).toEqual([true, true])
  }
})

it("lets no pull request from a fork ask for our own Mac", () => {
  const build = readFileSync(".github/workflows/build.yml", "utf8")
  const runner = /\n  mac:\n[\s\S]*?runs-on: ([^\n]*(?:\n {6,}[^\n]*)*)/.exec(build)?.[1]?.replace(/\s+/g, " ")
  expect(runner).toBe(
    ">- ${{ (github.event_name != 'pull_request' || " +
      "github.event.pull_request.head.repo.full_name == github.repository) && vars.FIND3R_MAC_RUNNER || 'macos-15' }}"
  )
})

it("publishes only the notarized Mac ZIP with the other two Edge archives", () => {
  const mac = jobOf("edge", "mac")
  const notarize = jobOf("edge", "notarize")
  const release = jobOf("edge", "release")
  expect(mac).toContain("name: mac-candidate")
  expect(mac).not.toContain("name: edge-mac")
  expect(notarize).toContain("github.ref == 'refs/heads/edge'")
  expect(notarize).toContain("needs: mac")
  expect(notarize).toContain("uses: ./.github/workflows/notarize.yml")
  expect(notarize).toContain("ref: ${{ github.sha }}")
  expect(release).toMatch(/needs: \[.*\bnotarize\b/)
  expect(release).toContain('pattern: "edge-@(mac|linux|windows)"')
  expect(release).not.toContain("mac-candidate")
})

it("lets only a release from edge build a service that reports, and its check know that", () => {
  const edge = readFileSync(".github/workflows/edge.yml", "utf8")
  const step = edge.split(/\n {6}- /).filter((one) => one.includes("FIND3R_REPORT_DSN"))
  const name = ["edge-mac.sh", "edge-linux.sh", "edge.bun.ts service", "windows.bun.ts pack edge"]
  expect(step).toHaveLength(name.length)
  for (const [index, one] of step.entries()) {
    expect(one).toContain(name[index])
    expect(one).toContain("github.event_name != 'pull_request' && github.ref == 'refs/heads/edge' &&")
  }
})

it("looks up the exact release target in GitHub before any signing or submission", () => {
  const find = jobOf("notarize", "find")
  expect(find).toContain("bun --no-env-file cmd/mac.bun.ts")
  expect(find).not.toContain('cmd/mac.bun.ts >>"$GITHUB_OUTPUT"')
  expect(find).toContain("MAC_TARGET: ${{ inputs.ref }}")
  expect(find).not.toMatch(/secrets\.|environment:|contents: write|continue-on-error/)
  expect(jobOf("notarize", "sign")).toContain("needs: find")
  for (const call of [jobOf("release", "build"), jobOf("build", "notarize"), jobOf("edge", "notarize")]) {
    expect(call).toContain("actions: read")
  }
})

it("saves an immutable signed ZIP and receipt before waiting, with separate certificate and account steps", () => {
  const job = jobOf("notarize", "sign")
  expect(job).toContain("environment: mac-release")
  expect(job).toContain("github.ref == 'refs/heads/main'")
  expect(job).toContain("github.ref == 'refs/heads/edge'")
  expect(job).toContain("github.event_name == 'push' || github.event_name == 'workflow_dispatch'")
  expect(job).toContain("ref: ${{ github.sha }}")
  expect(job).toContain("name: mac-candidate")
  expect(job).not.toMatch(/cache@|prepare|contents: write|continue-on-error|FIND3R_REPORT_DSN/)
  const steps = job.split(/\n {6}- /)
  const privateSteps = steps.filter((step) => step.includes("secrets."))
  expect(privateSteps.filter((step) => step.includes("secrets.APPLE_CERTIFICATE"))).toHaveLength(1)
  for (const step of privateSteps) {
    if (step.includes("secrets.APPLE_CERTIFICATE")) {
      expect(step).toContain("bash deploy/notarize.sh sign")
      expect(step).not.toContain("secrets.APPLE_ID")
    } else {
      expect(step).toContain("bash deploy/staple-mac.sh")
      expect(step).toContain("secrets.APPLE_ID")
    }
  }
  expect(job).not.toMatch(/deploy\/notarize.sh verify|overwrite: true|name: mac-stapled/)
  expect(job).toContain("needs.find.outputs.candidateHash")
  expect(job).toContain("artifact-ids: ${{ needs.find.outputs.candidateId }}")
  const index = (fragment: string) => steps.findIndex((step) => step.includes(fragment))
  const order = [
    "notarize.sh sign",
    "staple-mac.sh preflight",
    "name: mac-signed-",
    "MAC_ACTION",
    "name: mac-receipt-"
  ].map(index)
  expect(order.every((step, i) => step > (order[i - 1] ?? 0))).toBe(true)
  const staple = jobOf("notarize", "staple")
  expect(staple).toContain("needs: [find, sign]")
  expect(staple).toContain("bash deploy/notarize.sh staple")
  expect(staple).toContain("secrets.APPLE_ID")
  expect(staple).not.toMatch(/APPLE_CERTIFICATE|continue-on-error|deploy\/notarize.sh verify/)
  expect(staple).toContain("name: mac-stapled")
  expect(staple).toContain("path: .build/stapled/*.zip")
  for (const name of ["build", "ci", "release", "cache", "edge"]) {
    expect(readRepoFile(`.github/workflows/${name}.yml`)).not.toMatch(/secrets: inherit|environment: mac-release/)
  }
})

it("checks the packaged helper and installer against the release commit on a fresh Mac without credentials", () => {
  const find = jobOf("notarize", "find")
  expect(find).toContain("fetch-depth: 0")
  expect(find).toContain('git rev-list --count --first-parent "$MAC_TARGET"')
  expect(find).toContain("sequence: ${{ steps.target.outputs.sequence }}")
  const verify = jobOf("notarize", "verify")
  expect(verify).toContain("needs: [find, staple]")
  expect(verify).toContain("!cancelled() && needs.staple.result == 'success'")
  expect(verify).not.toMatch(/environment:|secrets\.|continue-on-error|if: always/)
  expect(verify).toContain("name: mac-stapled")
  expect(verify).toContain("APPLE_TEAM_ID: ${{ needs.staple.outputs.team }}")
  const steps = verify.split(/\n {6}- /)
  expect(steps.at(-2)).toContain("run: bash deploy/notarize.sh verify")
  expect(steps.at(-2)).toContain("MAC_TARGET: ${{ inputs.ref }}")
  expect(steps.at(-2)).toContain("MAC_SEQUENCE: ${{ needs.find.outputs.sequence }}")
  expect(steps.at(-1)).toContain("github.ref == 'refs/heads/edge' && 'edge-mac' || 'archive-mac'")
  expect(steps.at(-1)).toContain("path: .build/verified/*.zip")
})

it("passes the four environment secret names at every release call and keeps them out of every other job", () => {
  const names = ["APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD", "APPLE_ID", "APPLE_APP_PASSWORD"]
  const calls = [
    ["release", "build"],
    ["build", "notarize"],
    ["edge", "notarize"]
  ] as const
  for (const [workflow, job] of calls) {
    const source = readRepoFile(`.github/workflows/${workflow}.yml`) ?? ""
    const caller = jobOf(workflow, job)
    expect(source.replace(caller, "")).not.toContain("secrets.APPLE_")
    for (const name of names) expect(caller).toContain(`${name}: \${{ secrets.${name} }}`)
  }
  for (const name of ["ci", "cache"])
    expect(readRepoFile(`.github/workflows/${name}.yml`)).not.toContain("secrets.APPLE_")
})

it("collects a Mac trial on a pull request but requires Apple's result on main", () => {
  const mac = jobOf("build", "mac")
  const notarize = jobOf("build", "notarize")
  const collect = jobOf("build", "collect")
  expect(mac).toContain("name: mac-candidate")
  expect(mac).not.toContain("name: archive-mac")
  expect(notarize).toContain("needs: mac")
  expect(notarize).toContain("inputs.collect && github.ref == 'refs/heads/main'")
  expect(notarize).toContain("inputs.sign_mac && !inputs.trial_version")
  expect(jobOf("release", "build")).toContain("sign_mac: true")
  expect(jobOf("ci", "build")).toContain("sign_mac: false")
  expect(notarize).toContain("uses: ./.github/workflows/notarize.yml")
  expect(notarize).toContain("ref: ${{ inputs.ref }}")
  expect(collect).toMatch(/needs: \[.*\bnotarize\b/)
  expect(collect).toContain("needs.notarize.result == 'success'")
  const trial = "github.event_name == 'pull_request' || github.event_name == 'merge_group'"
  expect(collect).toContain(`((${trial}) && needs.notarize.result == 'skipped')`)
  const candidate = collect.split(/\n {6}- /).find((step) => step.includes("name: mac-candidate"))
  expect(candidate?.split("\n")[0]).toBe(`if: ${trial}`)
  expect(collect).toContain("pattern: archive-*")
})

it("classifies every file imported or read by real tests and scripts as affecting that job", () => {
  const graph = buildRepoGraph()
  const expectAffects = (path: string, job: keyof typeof allSlow) => {
    const scope = PlanScope({ changed: [path], baseVerified: true, graph })
    expect(scope[job], `${path} must trigger ${job}`).toBe(true)
  }

  // Every transitive import of smoke entrypoints and live tests must trigger smoke.
  for (const path of graph.smoke) expectAffects(path, "smoke")
  // Every file COPY'd into deploy/Dockerfile must trigger smoke.
  for (const path of [
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "LICENSE",
    "cmd/build-web.bun.ts",
    "cmd/notice.bun.ts",
    "cmd/notice.ts",
    ...walkFiles("deploy/notice"),
    "deploy/Dockerfile",
    "deploy/smoke.sh",
    "deploy/remote.compose.yaml",
    ".dockerignore"
  ]) {
    expectAffects(path, "smoke")
  }

  // Every transitive import of server/web entrypoints and deploy/server.sh inputs must trigger server.
  for (const path of graph.server) expectAffects(path, "server")
  for (const path of [
    "deploy/server.sh",
    "LICENSE",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    ...walkFiles("deploy/notice").filter((one) => /bun-[^/]+\.txt$/.test(one))
  ]) {
    expectAffects(path, "server")
  }

  // Every transitive import of Mac helper/notice and deploy/gpui.sh + mac.sh inputs must trigger mac.
  for (const path of graph.mac) expectAffects(path, "mac")
  for (const path of [
    "deploy/gpui.sh",
    "deploy/mac.sh",
    "deploy/icon.png",
    "LICENSE",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "app/desktop/gpui/Cargo.toml",
    "app/desktop/gpui/Cargo.lock",
    ...walkFiles("app/desktop/frame"),
    ...walkFiles("deploy/notice")
  ]) {
    expectAffects(path, "mac")
  }

  // Every transitive import of the Windows package and of the live suites it runs, and what the package holds.
  for (const path of graph.windows) expectAffects(path, "windows")
  for (const path of [
    "deploy/window.ps1",
    "deploy/icon.ico",
    ".cargo/config.toml",
    "LICENSE",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "vitest.live.config.ts",
    "app/desktop/gpui/Cargo.toml",
    "app/desktop/gpui/Cargo.lock",
    ...walkFiles("app/desktop/frame"),
    ...walkFiles("deploy/notice")
  ]) {
    expectAffects(path, "windows")
  }

  // Every file read by unit tests (cmd/notice.test.ts, cmd/frame.test.ts, lint/cli.test.ts) must trigger test.
  for (const path of [
    "oxlint.config.ts",
    "tsconfig.json",
    "package.json",
    "vitest.config.ts",
    "lint/plugin.ts",
    "lint/policy.ts",
    ...walkFiles("app/desktop/frame"),
    ...walkFiles("deploy/notice")
  ]) {
    expectAffects(path, "test")
  }
})

it("retains deleted entrypoint roots in the import graph so deleting them still triggers their jobs", () => {
  const deletedGraph = BuildImportGraph(() => undefined)
  expect(PlanScope({ changed: ["cmd/seed.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: false,
    windows: false
  })
  expect(PlanScope({ changed: ["cmd/smoke.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: false,
    windows: false
  })
  expect(PlanScope({ changed: ["cmd/build-web.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: true,
    server: true,
    mac: false,
    windows: false
  })
  expect(PlanScope({ changed: ["app/desktop/main.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: false,
    server: false,
    mac: true,
    windows: true
  })
})

it("trials versioning for changesets, config and CHANGELOG.md without forcing a Mac build", () => {
  const graph = buildRepoGraph()
  for (const path of [".changeset/my-fix.md", ".changeset/config.json", "CHANGELOG.md", "package.json"]) {
    expect(NeedsVersionTrial([path]), path).toBe(true)
  }
  expect(NeedsVersionTrial(["README.md", "client/usecase/finder.usecase.ts"])).toBe(false)

  // Ordinary PR with code in client/ and a changeset trials versioning in plan, skips Mac and collect.
  const ordinary = ["client/usecase/finder.usecase.ts", ".changeset/my-fix.md"]
  expect(NeedsVersionTrial(ordinary)).toBe(true)
  expect(IsReleaseInput(ordinary)).toBe(false)
  expect(PlanScope({ changed: ordinary, baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: true,
    mac: false,
    windows: false
  })
})

it("flags release inputs so PRs trial versioning and archive collection", () => {
  for (const path of [
    ".github/workflows/release.yml",
    ".github/workflows/build.yml",
    "cmd/release.ts",
    "cmd/release.bun.ts",
    "cmd/mac.ts",
    "cmd/mac.bun.ts",
    "cmd/git.bun.ts",
    "cmd/notice.ts",
    "deploy/server.sh",
    "deploy/gpui.sh",
    "deploy/mac.sh",
    "deploy/check-mac.sh",
    "deploy/notarize.sh",
    "deploy/staple-mac.sh",
    "deploy/release.json",
    "deploy/window.ps1",
    "cmd/windows.ts",
    "cmd/windows.bun.ts",
    ".cargo/config.toml",
    "deploy/notice/bun-1.5.0.txt",
    "package.json",
    "LICENSE"
  ]) {
    expect(IsReleaseInput([path]), path).toBe(true)
  }
  expect(IsReleaseInput(["README.md", "app/web/main.ts"])).toBe(false)
})

it("balances slowest test files across shards and verifies exact shard union", () => {
  const all = [
    "server/usecase/work.usecase.test.ts",
    "server/usecase/transfer.usecase.test.ts",
    "server/usecase/listing.usecase.test.ts",
    "cmd/run.test.ts",
    "cmd/reservation.test.ts",
    "cmd/wait.test.ts",
    "app/web/main.test.ts",
    "cmd/ci.test.ts",
    "cmd/release.test.ts"
  ]
  const shard = [1, 2, 3].map((index) => ShardFile(all, index, 3))
  expect(shard[0]).toContain("server/usecase/work.usecase.test.ts")
  expect(shard[1]).toContain("server/usecase/transfer.usecase.test.ts")
  expect(shard[2]).toContain("server/usecase/listing.usecase.test.ts")
  expect(shard[0]).not.toContain("server/usecase/transfer.usecase.test.ts")
  expect(shard[1]).not.toContain("server/usecase/listing.usecase.test.ts")
  expect(Effect.runSync(VerifyShardUnion(all, shard))).toBeUndefined()

  const missing = Effect.runSync(Effect.flip(VerifyShardUnion(all, [shard[0] ?? [], shard[1] ?? []])))
  expect(missing).toBeInstanceOf(CiError)
  expect(missing.message).toContain("missing")

  const duplicate = Effect.runSync(
    Effect.flip(VerifyShardUnion(all, [shard[0] ?? [], shard[1] ?? [], [...(shard[2] ?? []), all[0] ?? ""]]))
  )
  expect(duplicate).toBeInstanceOf(CiError)
  expect(duplicate.message).toContain("duplicate")

  const extra = Effect.runSync(Effect.flip(VerifyShardUnion(all, [[...all, "cmd/extra.test.ts"]])))
  expect(extra).toBeInstanceOf(CiError)
  expect(extra.message).toContain("unexpected")
})

it.effect("refuses any version decrease or non-generated version edit in package.json", () =>
  Effect.gen(function* () {
    // Unchanged version is allowed.
    expect(yield* CheckVersionChange("0.1.1", "0.1.1")).toBe("unchanged")
    // Strictly higher semver requires exact generated tree verification by caller.
    expect(yield* CheckVersionChange("0.1.1", "0.1.2")).toBe("increase")
    // Version decrease (e.g. 0.1.1 back to 0.1.0) or malformed version is always refused.
    const decrease = yield* Effect.flip(CheckVersionChange("0.1.1", "0.1.0"))
    expect(decrease).toBeInstanceOf(CiError)
    expect(decrease.message).toContain("0.1.1")
    expect(decrease.message).toContain("0.1.0")
    const malformed = yield* Effect.flip(CheckVersionChange("0.1.1", "0.1.1-beta.1"))
    expect(malformed).toBeInstanceOf(CiError)
  })
)

it.effect("lets Edge restore the merged main version and rejects both a copied and a stale number", () =>
  Effect.gen(function* () {
    yield* CheckEdgeVersion("0.8.0", "0.8.0")
    expect(yield* Effect.flip(CheckEdgeVersion("0.8.0", "0.7.0"))).toBeInstanceOf(CiError)
    expect(yield* Effect.flip(CheckEdgeVersion("0.7.0", "0.8.0"))).toBeInstanceOf(CiError)
  })
)

it("compares semantic versions numerically", () => {
  expect(IsSemverAbove("0.2.0", "0.1.1")).toBe(true)
  expect(IsSemverAbove("0.10.0", "0.2.0")).toBe(true)
  expect(IsSemverAbove("0.1.1", "0.1.1")).toBe(false)
  expect(IsSemverAbove("0.1.0", "0.1.1")).toBe(false)
  expect(IsSemverAbove("not-semver", "0.1.1")).toBe(false)
})

const makeStatements = (total: number, covered: number) => {
  const statementMap = Object.fromEntries(
    Array.from({ length: total }, (_, index) => [
      String(index),
      { start: { line: index + 1, column: 0 }, end: { line: index + 1, column: 5 } }
    ])
  )
  const s = Object.fromEntries(Array.from({ length: total }, (_, index) => [String(index), index < covered ? 1 : 0]))
  return {
    "/repo/a.ts": {
      path: "/repo/a.ts",
      statementMap,
      fnMap: {
        "0": {
          name: "f",
          decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          line: 1
        }
      },
      branchMap: {
        "0": {
          loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          type: "if",
          locations: [{ start: { line: 1, column: 0 }, end: { line: 1, column: 5 } }],
          line: 1
        }
      },
      s,
      f: { "0": 1 },
      b: { "0": [1] }
    }
  }
}

it.effect("rejects 2699/2999 (89.9967%) and empty coverage maps using Istanbul and vitest.config.ts thresholds", () =>
  Effect.gen(function* () {
    // 2699 / 2999 = 89.9967% — Istanbul floors to 89.99%, which MUST fail the 90% threshold.
    const justUnder = createCoverageMap(makeStatements(2999, 2699))
    const underError = yield* Effect.flip(VerifyCoverageMap(justUnder))
    expect(underError).toBeInstanceOf(CiError)
    expect(underError.message).toContain("89.99%")

    // Exactly 2700 / 3000 = 90.00% passes.
    const exact = createCoverageMap(makeStatements(3000, 2700))
    const ok = yield* VerifyCoverageMap(exact)
    expect(ok.statements).toBe(90)

    // Empty coverage map (0 statements / "Unknown" pct) MUST fail, never pass as 100%.
    const empty = createCoverageMap({})
    const emptyError = yield* Effect.flip(VerifyCoverageMap(empty))
    expect(emptyError).toBeInstanceOf(CiError)
    expect(emptyError.message).toContain("empty")
  })
)

it("a job that runs changeset version has the whole history, and a limit", () => {
  const build = readFileSync(".github/workflows/build.yml", "utf8")
  const version = "run: bun ./node_modules/.bin/changeset version\n"
  const job = build.split(/^(?= {2}[a-z-]+:\n)/m).filter((text) => text.includes(version))
  expect(job).toHaveLength(4)
  for (const text of job) {
    expect(text).toContain("fetch-depth: 0\n")
    expect(text).toContain(`timeout-minutes: 5\n        ${version}`)
  }
})
