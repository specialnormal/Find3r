import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import * as Schema from "effect/Schema"
import { expect, it, onTestFinished } from "vitest"

const root = dirname(import.meta.dirname)
const Report = Schema.fromJsonString(
  Schema.Struct({ diagnostics: Schema.Array(Schema.Struct({ filename: Schema.String, code: Schema.String })) })
)

/** Runs the real CLI and config in a throwaway project, which the rule tester cannot cover. */
const run = (file: Record<string, string>) => {
  mkdirSync(join(root, ".eval"), { recursive: true })
  const project = mkdtempSync(join(root, ".eval", "lint-"))
  onTestFinished(() => rmSync(project, { recursive: true, force: true }))
  for (const name of ["oxlint.config.ts", "tsconfig.json", "package.json", "lint/plugin.ts", "lint/policy.ts"]) {
    cpSync(join(root, name), join(project, name))
  }
  for (const [name, code] of Object.entries(file)) {
    mkdirSync(dirname(join(project, name)), { recursive: true })
    writeFileSync(join(project, name), code)
  }
  const bin = join(root, "node_modules/oxlint/bin/oxlint")
  const { stdout } = spawnSync(process.execPath, [bin, "--no-ignore", "--format", "json", "."], {
    cwd: project,
    encoding: "utf8"
  })
  return Schema.decodeSync(Report)(stdout)
    .diagnostics.map(({ filename, code }) => `${filename} ${code}`)
    .sort()
}

it("passes a layered chain and reports project and native rules together", () => {
  expect(
    run({
      "shared/dto/key.dto.ts": "export const Key = 1\n",
      "server/repository/key.repository.ts": 'import { Key } from "@/shared/dto/key.dto"\n\nexport const Read = Key\n',
      "server/usecase/key.usecase.ts":
        'import { Read } from "../repository/key.repository"\n\nexport const Run = Read\n',
      "server/usecase/cast.usecase.ts": 'export const Run = JSON.parse("1") as number\n',
      "client/usecase/any.usecase.ts":
        'import type { Run } from "@/server/usecase/key.usecase"\n\nexport type A = typeof Run | any\n',
      "server/service/key.ts": "export {}\n"
    })
  ).toEqual([
    "client/usecase/any.usecase.ts project(direction)",
    "client/usecase/any.usecase.ts typescript(no-explicit-any)",
    "server/service/key.ts project(placement)",
    "server/usecase/cast.usecase.ts typescript(consistent-type-assertions)"
  ])
})
