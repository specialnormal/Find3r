import { expect, it } from "@effect/vitest"
import { Effect, Option, type Layer } from "effect"
import { describe } from "vitest"

import { LookDefault } from "@/shared/config/look.config"
import { DeskPlace, type Desk } from "@/shared/dto/desk.dto"
import { BucketName, FolderPrefix } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { DeskRepository } from "./desk.repository"

export const SampleDesk: Desk = {
  place: DeskPlace.cases.Folder.make({
    location: {
      remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
      bucket: BucketName.make("photo"),
      prefix: FolderPrefix.make("%E0%B8%81/")
    }
  }),
  look: { ...LookDefault, view: "gallery", group: "modified", itemInfo: true }
}

/** What every `DeskRepository` must do. The layer must start without a desk. */
export const DeskRepositorySuite = <E>(name: string, layer: Layer.Layer<DeskRepository, E>) =>
  describe(`${name} desk repository`, () => {
    it.effect("brings back what was saved last", () =>
      Effect.gen(function* () {
        const desk = yield* DeskRepository
        expect(yield* desk.recall).toEqual(Option.none())
        yield* desk.save(SampleDesk)
        yield* desk.save({ ...SampleDesk, place: null })
        expect(yield* desk.recall).toEqual(Option.some({ ...SampleDesk, place: null }))
        yield* desk.save(SampleDesk)
        expect(yield* desk.recall).toEqual(Option.some(SampleDesk))
      }).pipe(Effect.provide(layer))
    )
  })
