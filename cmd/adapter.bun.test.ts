import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inflateSync } from "node:zlib"

import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"

import { DiskBunLayer } from "@/server/adapter/disk.bun.adapter"
import { DiskSuite } from "@/server/adapter/disk.suite.adapter"
import { FileBunFrom } from "@/server/adapter/file.bun.adapter"
import { FileSuite } from "@/server/adapter/file.suite.adapter"
import { KeyBunFrom } from "@/server/adapter/key.bun.adapter"
import { KeySuite } from "@/server/adapter/key.suite.adapter"
import { KeySourceName } from "@/shared/config/app.config"

import { Sample } from "./sample.bun"

it("makes PNG samples a browser can open", () => {
  for (const { body, key } of Sample.file.filter(({ key }) => key.endsWith(".png"))) {
    const png = Buffer.from(body)
    const at = png.indexOf("IDAT")
    const row = png.readUInt32BE(16) * 3 + 1
    const pixel = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)))
    expect(pixel.length, key).toBe(row * png.readUInt32BE(20))
  }
})

/** The suites the memory layers pass, against the real disk and Keychain. Run by `bun run test:live`. */

const fileLayer = Layer.unwrap(
  Effect.map(
    Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(join(tmpdir(), "find3r-live-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true }))
    ),
    FileBunFrom
  )
)
const none = { masterKey: Option.none(), masterKeyFile: Option.none() }

DiskSuite("Bun", DiskBunLayer)
FileSuite("Bun", fileLayer)
KeySuite("data file", KeyBunFrom({ ...none, keychain: false }).pipe(Layer.provide(fileLayer)), KeySourceName.DATA_FILE)

// An SSH session cannot open the Keychain, and Linux has none.
if (process.platform === "darwin" && process.env["SSH_CONNECTION"] === undefined) {
  /** Never the app's own item, which holds the key to real credentials. */
  const keychainItem = { service: "homelab.find3r.test", name: crypto.randomUUID() }
  const cleaned = Layer.effectDiscard(Effect.addFinalizer(() => Effect.promise(() => Bun.secrets.delete(keychainItem))))
  KeySuite(
    "Keychain",
    KeyBunFrom({ ...none, keychain: true, keychainItem }).pipe(Layer.provide(fileLayer), Layer.merge(cleaned)),
    KeySourceName.KEYCHAIN
  )
}
