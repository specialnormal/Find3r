import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { Archive, ReleaseUrl } from "@/shared/config/update.config"

import { LinkMemoryFrom, MakeLinkMemory } from "../adapter/link.memory.adapter"
import { ReleaseLayer, ReleaseRepository } from "./release.repository"

const memory = MakeLinkMemory()
const layer = ReleaseLayer.pipe(Layer.provide(LinkMemoryFrom(memory)))

it.effect("reads the newest version from where its page leads", () =>
  Effect.gen(function* () {
    const { latest } = yield* ReleaseRepository
    memory.answer.set(ReleaseUrl.LATEST, { status: 302, location: `${ReleaseUrl.TAG}0.10.2` })
    expect(yield* latest).toBe("0.10.2")
    for (const answer of [
      { status: 200, location: null },
      { status: 200, location: `${ReleaseUrl.TAG}0.10.2` },
      { status: 302, location: null },
      { status: 302, location: "https://github.com/login" },
      { status: 302, location: `${ReleaseUrl.TAG}0.3.0-edge.2` },
      { status: 302, location: `${ReleaseUrl.TAG}1.2.3/../../evil` },
      { status: 302, location: "https://evil.test/specialnormal/Find3r/releases/tag/v9.9.9" }
    ]) {
      memory.answer.set(ReleaseUrl.LATEST, answer)
      expect(yield* Effect.flip(latest), JSON.stringify(answer)).toMatchObject({ _tag: "ReleaseError" })
    }
    memory.answer.clear()
    expect(yield* Effect.flip(latest)).toMatchObject({ _tag: "ReleaseError" })
  }).pipe(Effect.provide(layer))
)

it.effect("knows whether a version has the package of this computer", () =>
  Effect.gen(function* () {
    const { has } = yield* ReleaseRepository
    const address = "https://github.com/specialnormal/Find3r/releases/download/v0.5.0/Find3r-0.5.0-windows-x64.zip"
    memory.answer.set(address, { status: 302, location: "https://objects.test/x" })
    expect(yield* has("0.5.0", Archive.WINDOWS)).toBe(true)
    memory.answer.set(address, { status: 404, location: null })
    expect(yield* has("0.5.0", Archive.WINDOWS)).toBe(false)
    memory.answer.set(address, { status: 503, location: null })
    expect(yield* Effect.flip(has("0.5.0", Archive.WINDOWS))).toMatchObject({ _tag: "ReleaseError" })
  }).pipe(Effect.provide(layer))
)
