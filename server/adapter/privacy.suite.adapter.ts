import { expect, it } from "@effect/vitest"
import { Effect, type Layer, type Scope } from "effect"
import { describe } from "vitest"

import { Privacy, PrivacyCode, PrivacyKind } from "./privacy.adapter"
import { RefusalOf } from "./refusal.suite.adapter"

export interface PrivacyStage {
  /** A path below an empty folder that is there. */
  readonly path: (name: string) => string
  /** Makes a file or folder that others may read. */
  readonly expose: (path: string, kind: PrivacyKind) => Effect.Effect<void>
}

/** What every `Privacy` implementation must do. */
export const PrivacySuite = <R, E>(
  name: string,
  layer: Layer.Layer<R | Privacy, E>,
  stage: Effect.Effect<PrivacyStage, never, R | Scope.Scope>
) =>
  describe(`${name} privacy`, () => {
    it.effect("makes files and folders that are closed at once, and never over something", () =>
      Effect.gen(function* () {
        const [privacy, { expose, path }] = [yield* Privacy, yield* stage]
        for (const kind of Object.values(PrivacyKind)) {
          const own = path(`own-${kind}`)
          yield* privacy.create(own, kind)
          expect(yield* privacy.isClosed(own), kind).toBe(true)
          expect((yield* RefusalOf(privacy.create(own, kind))).code).toBe(PrivacyCode.EXISTS)
          const other = path(`other-${kind}`)
          yield* expose(other, kind)
          expect((yield* RefusalOf(privacy.create(other, kind))).code).toBe(PrivacyCode.EXISTS)
          expect(yield* privacy.isClosed(other), kind).toBe(false)
        }
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("closes what is open to others", () =>
      Effect.gen(function* () {
        const [privacy, { expose, path }] = [yield* Privacy, yield* stage]
        for (const kind of Object.values(PrivacyKind)) {
          yield* expose(path(kind), kind)
          expect(yield* privacy.isClosed(path(kind)), kind).toBe(false)
          for (const _ of ["first", "again"]) {
            yield* privacy.close(path(kind), kind)
            expect(yield* privacy.isClosed(path(kind)), kind).toBe(true)
          }
        }
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("reads what is closed", () =>
      Effect.gen(function* () {
        const [privacy, { path }] = [yield* Privacy, yield* stage]
        yield* privacy.create(path("own"), PrivacyKind.FILE)
        expect(yield* privacy.read(path("own"))).toBe("")
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("says that nothing is there", () =>
      Effect.gen(function* () {
        const [privacy, { path }] = [yield* Privacy, yield* stage]
        const none = path("none")
        for (const refused of [
          Effect.asVoid(privacy.isClosed(none)),
          Effect.asVoid(privacy.read(none)),
          privacy.close(none, PrivacyKind.FILE),
          privacy.create(path("none/a"), PrivacyKind.FILE),
          privacy.create(path("none/a"), PrivacyKind.FOLDER)
        ]) {
          expect((yield* RefusalOf(refused)).code).toBe(PrivacyCode.ABSENT)
        }
        expect(privacy.repair(none)).toContain(none)
      }).pipe(Effect.scoped, Effect.provide(layer))
    )
  })
