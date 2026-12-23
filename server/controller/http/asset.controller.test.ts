import { expect, it } from "@effect/vitest"
import { ByteSize, Effect, FileSystem, Layer, Option, Path, PlatformError } from "effect"
import { HttpPlatform, HttpRouter, HttpServerResponse } from "effect/http"

import { AssetControllerFrom } from "./asset.controller"

const file = new Map([
  ["/web/index.html", "<!doctype html>"],
  ["/web/main.js", "main()"]
])
const info: FileSystem.File.Info = {
  type: "File",
  size: ByteSize.bytes(6),
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode: 0,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  blksize: Option.none(),
  blocks: Option.none()
}
const disk = FileSystem.layerNoop({
  stat: (path) =>
    path === "/web"
      ? Effect.succeed({ ...info, type: "Directory" })
      : file.has(path)
        ? Effect.succeed(info)
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: path
            })
          )
})
const platform = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: { algorithms: new Set<never>(), compressResponse: Effect.succeed },
  fileResponse: (path) => Effect.succeed(HttpServerResponse.text(file.get(path) ?? "", { headers: { etag: '"1"' } })),
  fileWebResponse: () => Effect.die("unused")
})

it.effect("serves the app shell under a strict policy and revalidates every file", () =>
  Effect.gen(function* () {
    const web = HttpRouter.toWebHandler(AssetControllerFrom("/web").pipe(Layer.provide([disk, platform, Path.layer])), {
      disableLogger: true
    })
    yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
    const send = (path: string, headers: Record<string, string> = {}) =>
      Effect.promise(() => web.handler(new Request(`http://nas.test${path}`, { headers })))

    const shell = yield* send("/")
    expect([shell.status, yield* Effect.promise(() => shell.text())]).toEqual([200, "<!doctype html>"])
    const policy = shell.headers.get("content-security-policy") ?? ""
    for (const rule of ["default-src 'none'", "script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) {
      expect(policy.split("; ")).toContain(rule)
    }
    expect(policy).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/)
    expect(shell.headers.get("cache-control")).toBe("no-cache")

    expect((yield* send("/main.js")).headers.get("content-type")).toBe("text/javascript; charset=utf-8")
    // A reload inside the app gets the shell; a missing file does not.
    expect((yield* send("/remote/photo", { accept: "text/html" })).status).toBe(200)
    expect((yield* send("/missing.js", { accept: "text/html" })).status).toBe(404)
    expect((yield* send("/%2e%2e/etc/passwd")).status).toBe(404)
    expect((yield* send("/main.js", { "if-none-match": '"1"' })).status).toBe(304)
  }).pipe(Effect.scoped)
)
