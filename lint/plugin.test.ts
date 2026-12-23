import { RuleTester } from "oxlint/plugins-dev"
import { describe, it } from "vitest"

import { Rule } from "./plugin.ts"

RuleTester.describe = describe
RuleTester.it = it
const cwd = "/repo"
const tester = new RuleTester({ cwd })
const at = (filename: string, code = "export {}") => ({
  name: `${filename}: ${code}`,
  filename: `${cwd}/${filename}`,
  code
})
const bad = (filename: string, code?: string) => ({ ...at(filename, code), errors: 1 })

tester.run("placement", Rule.placement, {
  valid: [
    at("vitest.config.ts"),
    at("lint/plugin.ts"),
    at("cmd/frame.bun.ts"),
    at("shared/dto/key.dto.ts"),
    at("server/adapter/s3.adapter.ts"),
    at("server/adapter/s3.bun.adapter.ts"),
    at("server/adapter/s3.memory.adapter.test.ts"),
    at("server/adapter/s3.suite.adapter.ts"),
    at("server/repository/object.mapper.ts"),
    at("server/controller/rpc/finder.controller.ts"),
    at("app/web/main.tsx"),
    at("app/web/controller/sidebar/remote.controller.ts"),
    at("app/api/main.bun.ts")
  ],
  invalid: [
    bad("server/service/s3.ts"),
    bad("server/adapter/s3.ts"),
    bad("server/adapter/s3.port.ts"),
    bad("server/adapter/S3.adapter.ts"),
    bad("server/usecase/job.bun.usecase.ts"),
    bad("client/adapter/finder.bun.adapter.ts"),
    bad("shared/dto/key.config.ts"),
    bad("server/controller/s3.controller.ts"),
    bad("app/web/view.ts"),
    bad("app/mobile/main.ts")
  ]
})

tester.run("direction", Rule.direction, {
  valid: [
    at("server/controller/rpc/finder.controller.ts", 'import "@/server/usecase/job.usecase"'),
    at("server/usecase/job.usecase.ts", 'import "../repository/job.repository"'),
    at("server/repository/object.repository.ts", 'import "./object.mapper"'),
    at("server/repository/object.repository.ts", 'import "../adapter/s3.adapter"'),
    at("server/usecase/job.usecase.test.ts", 'import "../adapter/s3.memory.adapter"'),
    at("app/desktop/main.bun.ts", 'import "@/server/adapter/s3.adapter"'),
    at("app/api/main.bun.ts", 'import "@/server/adapter/s3.adapter"'),
    at("app/web/main.ts", 'import "@/client/adapter/finder.adapter"'),
    at("shared/dto/status.dto.ts", 'import { version } from "package.json"'),
    at("cmd/frame.ts", 'import "@/client/adapter/finder.memory.adapter"')
  ],
  invalid: [
    bad("server/controller/rpc/finder.controller.ts", 'import "@/server/repository/job.repository"'),
    bad("server/usecase/job.usecase.ts", 'import "../adapter/s3.adapter"'),
    bad("server/usecase/job.usecase.ts", 'import "../repository/object.mapper"'),
    bad("server/adapter/s3.adapter.ts", 'import type { A } from "../repository/object.repository"'),
    bad("server/repository/job.repository.ts", 'import "../adapter/file.memory.adapter"'),
    bad("client/usecase/open.usecase.ts", 'import "@/server/usecase/job.usecase"'),
    bad("server/usecase/job.usecase.ts", 'import "@/client/usecase/open.usecase"'),
    bad("app/web/main.ts", 'import "@/server/usecase/job.usecase"'),
    bad("app/web/main.ts", 'type A = import("@/server/usecase/job.usecase").A'),
    bad("app/web/controller/view.controller.ts", 'import "@/client/adapter/finder.adapter"'),
    bad("shared/dto/key.dto.ts", 'import "@/server/entity/job.entity"'),
    bad("shared/dto/key.dto.ts", 'import "@/lint/policy"'),
    bad("shared/dto/key.dto.ts", 'import "./key.dto.test"'),
    bad("server/controller/rpc/a.controller.ts", 'import "../../usecase/job.usecase"'),
    bad("server/usecase/job.usecase.ts", 'import "/etc/passwd"'),
    bad("server/usecase/job.usecase.ts", "import(name)")
  ]
})

tester.run("runtime", Rule.runtime, {
  valid: [
    at("server/adapter/file.bun.adapter.ts", 'import "node:fs"; Bun.file("a"); process.exit()'),
    at("server/adapter/file.adapter.ts", "const read = (process: string) => process"),
    at("client/usecase/open.usecase.ts", "document.title"),
    at("app/web/main.ts", 'import "effect/ui"'),
    at("app/api/main.bun.ts", 'import "@/server/adapter/file.bun.adapter"'),
    at("cmd/frame.bun.ts", 'import "node:fs"')
  ],
  invalid: [
    bad("server/adapter/file.adapter.ts", 'import "node:fs"'),
    bad("server/adapter/file.adapter.ts", 'import "fs"'),
    bad("server/adapter/file.adapter.ts", 'import "./file.bun.adapter"'),
    bad("server/adapter/file.bun.adapter.test.ts", 'import "./file.bun.adapter"'),
    bad("server/usecase/job.usecase.ts", 'import "@effect/platform-bun/BunFileSystem"'),
    bad("server/usecase/job.usecase.ts", "process.env"),
    bad("server/usecase/job.usecase.ts", 'Bun.file("a")'),
    bad("server/usecase/job.usecase.ts", "document.title"),
    bad("server/usecase/job.usecase.ts", 'import "effect/ui/html"')
  ]
})

tester.run("no-barrel", Rule["no-barrel"], {
  valid: [
    at("shared/dto/a.dto.ts", "const a = 1; export { a }"),
    at("shared/dto/a.dto.ts", "export default 1"),
    at("shared/dto/a.dto.ts", 'import { b } from "./b.dto"; export const a = b')
  ],
  invalid: [
    bad("shared/dto/a.dto.ts", 'export * from "./b.dto"'),
    bad("shared/dto/a.dto.ts", 'export type { B } from "./b.dto"'),
    bad("shared/dto/a.dto.ts", 'import { b } from "./b.dto"; export { b }'),
    bad("shared/dto/a.dto.ts", 'import b from "./b.dto"; export default b')
  ]
})

tester.run("test-layer", Rule["test-layer"], {
  valid: [
    at("server/usecase/job.usecase.test.ts", "it.effect()"),
    at("server/usecase/job.usecase.ts", "it.live()"),
    at("server/usecase/job.usecase.test.ts", "it[name]()")
  ],
  invalid: [
    bad("server/usecase/job.usecase.test.ts", "it.live()"),
    bad("server/adapter/file.suite.adapter.ts", "it.live()"),
    bad("server/usecase/job.usecase.test.ts", 'vi.mock("a")')
  ]
})
