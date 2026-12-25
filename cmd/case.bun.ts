import { join, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem } from "effect"

import { CaseTable, EveryLetter } from "./case"

/** Writes the letters of this Bun for the service of Edge, and prints the sums that its tests hold. */
const Place = { TABLE: join(resolve(import.meta.dirname, "../edge/service/native"), "case.h") } as const
const Form = {
  lower: (letter) => letter.toLowerCase(),
  upper: (letter) => letter.toUpperCase(),
  nfc: (letter) => letter.normalize("NFC"),
  nfd: (letter) => letter.normalize("NFD"),
  nfkd: (letter) => letter.normalize("NFKD")
} as const satisfies Record<string, (letter: string) => string>

const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  yield* system.writeFileString(Place.TABLE, CaseTable())
  yield* Effect.forEach(Object.entries(Form), ([name, map]) =>
    Console.log(name, new Bun.CryptoHasher("sha256").update(EveryLetter(map)).digest("hex"))
  )
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
