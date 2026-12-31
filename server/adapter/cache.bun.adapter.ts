import { Database } from "bun:sqlite"
import { join, resolve } from "node:path"

import { Effect, Layer, Option, Schema, Semaphore } from "effect"

import { DataPath } from "@/shared/config/app.config"

import { CacheKind } from "../config/cache.config"
import { Cache } from "./cache.adapter"
import { CodeOf } from "./durable.bun.adapter"
import { File, FileReason, type FileError } from "./file.adapter"

/** Raise `VERSION` with every change of the table. The old cache is then thrown away. */
const Format = { APPLICATION: 1_177_764_657, VERSION: 1, PAGE: 98_304 } as const

const table = `
CREATE TABLE entry (
  place  BLOB    NOT NULL PRIMARY KEY CHECK (length(place) = 32),
  remote TEXT    NOT NULL,
  kind   TEXT    NOT NULL CHECK (kind IN ('listing', 'bucket', 'preview')),
  used   INTEGER NOT NULL CHECK (used >= 0),
  size   INTEGER NOT NULL CHECK (size = length(sealed)),
  sealed BLOB    NOT NULL
) STRICT;
CREATE INDEX entry_used ON entry (kind, used, size);
PRAGMA application_id = ${Format.APPLICATION};
PRAGMA user_version = ${Format.VERSION};
`

/**
 * Nothing waits for the disk: a process that dies loses nothing by it, and after a power cut the seal of each entry tells
 * what is whole. 98,304 pages of 4 KiB are 384 MiB, which the limits of the usecases stay below.
 */
const setting = [
  "trusted_schema = OFF",
  "busy_timeout = 0",
  "journal_mode = DELETE",
  "synchronous = OFF",
  "secure_delete = OFF",
  `max_page_count = ${Format.PAGE}`
]

const Identity = Schema.Struct({ application: Schema.Int, version: Schema.Int, count: Schema.Int })
const SealedRow = Schema.NullOr(Schema.Struct({ sealed: Schema.instanceOf(Uint8Array) }))
const SizeRow = Schema.Struct({ size: Schema.Finite })
const KindTotalRows = Schema.Array(Schema.Struct({ kind: Schema.Enum(CacheKind), size: Schema.Finite }))
const BeforeRow = Schema.NullOr(Schema.Struct({ kind: Schema.Enum(CacheKind), size: Schema.Finite }))
const OldRow = Schema.Struct({ rowid: Schema.Finite, kind: Schema.Enum(CacheKind), size: Schema.Finite })

const prepare = (database: Database) => {
  const { application, count, version } = Schema.decodeUnknownSync(Identity)(
    database
      .query(
        `SELECT (SELECT application_id FROM pragma_application_id) AS application,
                (SELECT user_version FROM pragma_user_version) AS version,
                (SELECT count(*) FROM sqlite_schema) AS count`
      )
      .get()
  )
  const isNew = application === 0 && version === 0 && count === 0
  if (!isNew && (application !== Format.APPLICATION || version !== Format.VERSION)) throw new Error("Another format")
  for (const text of setting) database.run(`PRAGMA ${text}`)
  if (isNew) database.transaction(() => database.run(table)).immediate()
}

const readTotals = (database: Database) => {
  const rows = Schema.decodeUnknownSync(KindTotalRows)(
    database.query("SELECT kind, total(size) AS size FROM entry GROUP BY kind").all()
  )
  return new Map<CacheKind, number>(rows.map(({ kind, size }) => [kind, size]))
}

/** Needs the data directory held by `File`. */
export const CacheBunFrom = (directory: string) =>
  Layer.effect(
    Cache,
    Effect.gen(function* () {
      const file = yield* File
      const path = join(resolve(directory), DataPath.CACHE)
      let held: Database | undefined
      /** Exact bytes per kind, kept in step with every successful write. Loaded from the table on every open. */
      let totals = new Map<CacheKind, number>()
      let stale = false
      /** Whether the first look at the file happened, so that a failure is not tried again on every call. */
      let started = false
      /** Two at once would each open a file, and one of them would be removed below the other. */
      const gate = yield* Semaphore.make(1)
      yield* Effect.addFinalizer(() => Effect.sync(() => held?.close()))

      const open = Effect.gen(function* () {
        // SQLite would make it as open as the umask says. An existing file is left alone; only one that is missing is made.
        yield* file.modified(DataPath.CACHE).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => file.create(DataPath.CACHE, ""),
              onSome: () => Effect.void
            })
          ),
          Effect.catchIf(
            ({ reason }) => reason === FileReason.EXISTS,
            () => Effect.void
          )
        )
        yield* Effect.try({
          try: () => {
            const database = new Database(path, { strict: true })
            try {
              prepare(database)
              totals = readTotals(database)
              stale = false
            } catch (error) {
              database.close()
              throw error
            }
            held = database
          },
          catch: CodeOf
        })
      })

      /** Without a cache everything still works, so a failure only leaves it out until the next start. */
      const renewLocked = Effect.sync(() => {
        held?.close()
        held = undefined
        totals = new Map()
        stale = false
      }).pipe(
        Effect.andThen(Effect.forEach([`${DataPath.CACHE}-journal`, DataPath.CACHE], file.remove, { discard: true })),
        Effect.andThen(open),
        Effect.as(true),
        Effect.catch(() => Effect.as(Effect.logWarning("Find3r runs without a cache."), false))
      )
      const renew = gate.withPermit(
        Effect.suspend(() => {
          started = true
          return renewLocked
        })
      )
      const rebuildWith = (again: Effect.Effect<boolean>) => (reason: string | FileError) =>
        Effect.andThen(
          Effect.logWarning(`The cache is made anew: ${typeof reason === "string" ? reason : reason.detail}`),
          again
        )
      const rebuild = rebuildWith(renew)
      const rebuildLocked = rebuildWith(renewLocked)

      /** The cache is opened when something first asks for it, so a start that needs none does not touch the disk. */
      const ready = Effect.suspend(() => {
        if (started) return Effect.void
        return Effect.uninterruptible(
          gate.withPermit(
            Effect.suspend(() => {
              if (started) return Effect.void
              started = true
              return Effect.catch(open, rebuildLocked)
            })
          )
        )
      })

      const step = <A>(missing: A, work: (database: Database) => A) =>
        ready.pipe(
          Effect.flatMap(() =>
            Effect.suspend(() => {
              if (!held) return Effect.succeed(missing)
              try {
                return Effect.succeed(work(held))
              } catch (error) {
                // Totals may be off whenever the database did not answer as expected. The next use reloads them.
                stale = true
                const code = CodeOf(error)
                // A full disk or a write that failed says nothing about what is there.
                const isWhole = /^SQLITE_(?:FULL|IOERR|READONLY|BUSY|NOMEM|CONSTRAINT|TOOBIG)/.test(code)
                return Effect.as(
                  isWhole ? Effect.logWarning(`The cache was not changed: ${code}`) : rebuild(code),
                  missing
                )
              }
            })
          )
        )
      const fresh = (database: Database) => {
        if (!stale) return
        totals = readTotals(database)
        stale = false
      }
      /** What is removed for good leaves no trace in the file. */
      const wipe = (work: (database: Database) => void) =>
        step(undefined, (database) => {
          database.run("PRAGMA secure_delete = ON")
          try {
            const next = database
              .transaction(() => {
                work(database)
                return readTotals(database)
              })
              .immediate()
            totals = next
            stale = false
          } finally {
            database.run("PRAGMA secure_delete = OFF")
          }
        })

      return Cache.of({
        read: (place) =>
          step(Option.none(), (database) => {
            const found = database.query("SELECT sealed FROM entry WHERE place = ?1").get(place)
            return Option.fromUndefinedOr(Schema.decodeUnknownSync(SealedRow)(found)?.sealed)
          }),
        write: ({ kind, place, remote, sealed, used }) =>
          step(undefined, (database) => {
            fresh(database)
            const before = Schema.decodeUnknownSync(BeforeRow)(
              database.query("SELECT kind, size FROM entry WHERE place = ?1").get(place)
            )
            database
              .query(
                `INSERT INTO entry (place, remote, kind, used, size, sealed) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT (place) DO UPDATE SET used = excluded.used, size = excluded.size, sealed = excluded.sealed`
              )
              .run(place, remote, kind, used, sealed.length, sealed)
            if (before !== null) totals.set(before.kind, Math.max(0, (totals.get(before.kind) ?? 0) - before.size))
            totals.set(kind, (totals.get(kind) ?? 0) + sealed.length)
          }),
        touch: (place, used) =>
          step(undefined, (database) => {
            database.query("UPDATE entry SET used = ?2 WHERE place = ?1").run(place, used)
          }),
        drop: (place) =>
          step(undefined, (database) => {
            fresh(database)
            const before = Schema.decodeUnknownSync(BeforeRow)(
              database.query("SELECT kind, size FROM entry WHERE place = ?1").get(place)
            )
            database.query("DELETE FROM entry WHERE place = ?1").run(place)
            if (before !== null) totals.set(before.kind, Math.max(0, (totals.get(before.kind) ?? 0) - before.size))
          }),
        trim: (requested, size) =>
          step(0, (database) => {
            fresh(database)
            const kinds = Array.from(new Set(requested))
            const taken = kinds.reduce((sum, own) => sum + (totals.get(own) ?? 0), 0)
            const excess = taken - size
            if (excess <= 0) return 0
            const next = database
              .transaction(() => {
                const byKind = new Map<CacheKind, number>()
                if (excess >= taken) {
                  database
                    .query("DELETE FROM entry WHERE kind IN (SELECT value FROM json_each(?1))")
                    .run(JSON.stringify(kinds))
                  for (const own of kinds) byKind.set(own, totals.get(own) ?? 0)
                  return { removed: taken, byKind }
                }
                const marks = kinds.map((_, index) => `?${index + 1}`).join(", ")
                const oldest = database
                  .query(`SELECT rowid, kind, size FROM entry WHERE kind IN (${marks}) ORDER BY used`)
                  .iterate(...kinds)
                const ids: number[] = []
                let removed = 0
                for (const found of oldest) {
                  const { rowid, kind, size: bytes } = Schema.decodeUnknownSync(OldRow)(found)
                  ids.push(rowid)
                  removed += bytes
                  byKind.set(kind, (byKind.get(kind) ?? 0) + bytes)
                  if (removed >= excess) break
                }
                if (ids.length > 0) {
                  database
                    .query("DELETE FROM entry WHERE rowid IN (SELECT value FROM json_each(?1))")
                    .run(JSON.stringify(ids))
                }
                return { removed, byKind }
              })
              .immediate()
            for (const [own, bytes] of next.byKind) totals.set(own, Math.max(0, (totals.get(own) ?? 0) - bytes))
            return next.removed
          }),
        clear: (remote) =>
          wipe((database) => {
            database.query("DELETE FROM entry WHERE remote = ?1").run(remote)
          }),
        retain: (remote) =>
          wipe((database) => {
            const kept = JSON.stringify(remote)
            database.query("DELETE FROM entry WHERE remote NOT IN (SELECT value FROM json_each(?1))").run(kept)
          }),
        size: step(Option.none(), (database) => {
          const found = database.query("SELECT total(size) AS size FROM entry").get()
          return Option.some(Schema.decodeUnknownSync(SizeRow)(found).size)
        }),
        // Whole, so that a write of before does not come between.
        renew: Effect.uninterruptible(renew)
      })
    })
  )
