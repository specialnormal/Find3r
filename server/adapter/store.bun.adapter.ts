import { Database } from "bun:sqlite"
import { closeSync, openSync, readSync } from "node:fs"
import { join, resolve } from "node:path"

import { Effect, Layer, Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"

import { CodeOf } from "./durable.bun.adapter"
import { File, FileReason } from "./file.adapter"
import { Store, StoreError, StoreReason } from "./store.adapter"

/** Raise `VERSION` with every change of a table, and add the step that leads from the last one. */
const Format = { APPLICATION: 1_181_627_250, VERSION: 1 } as const

const table = `
CREATE TABLE vault  (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL) STRICT;
CREATE TABLE remote (id TEXT NOT NULL PRIMARY KEY, sealed TEXT NOT NULL) STRICT, WITHOUT ROWID;
PRAGMA application_id = ${Format.APPLICATION};
PRAGMA user_version = ${Format.VERSION};
`

/**
 * One process holds the directory, so nobody waits for a lock. `EXTRA` also makes the end of the journal durable, and
 * macOS needs `fullfsync`, or the drive's cache would still hold the write.
 */
const setting = [
  "trusted_schema = OFF",
  "busy_timeout = 0",
  "journal_mode = DELETE",
  "synchronous = EXTRA",
  "fullfsync = ON",
  "secure_delete = ON"
]

const Identity = Schema.Struct({ application: Schema.Int, version: Schema.Int, count: Schema.Int })
const RecordRow = Schema.Array(Schema.Struct({ record: Schema.String }))
const RemoteRow = Schema.Array(Schema.Struct({ id: Schema.String, sealed: Schema.String }))
const IdRow = Schema.Array(Schema.Struct({ id: Schema.String }))

const corrupt = (detail: string) => new StoreError({ reason: StoreReason.CORRUPT, detail })
const isDamage = (code: string) => /^SQLITE_(?:CORRUPT|NOTADB|SCHEMA)/.test(code)

/** Codes only, since a message of SQLite may quote what it read. */
const step = <A>(reason: StoreError["reason"], work: () => A) =>
  Effect.try({
    try: work,
    catch: (error) => {
      if (error instanceof StoreError) return error
      const code = CodeOf(error)
      if (isDamage(code)) return corrupt(`${DataPath.STORE} is damaged: ${code}`)
      return new StoreError({ reason, detail: `Cannot ${reason} ${DataPath.STORE}: ${code}` })
    }
  })

/** Where the header of an SQLite file keeps its identity, and whether it has a log beside it, which none of ours has. */
const Header = { SIZE: 100, LOG: 18, APPLICATION: 68 } as const

/** Opens no database, because closing one that another program left half way would finish its work. */
const inspect = (path: string) => {
  const byte = Buffer.alloc(Header.SIZE)
  const handle = openSync(path, "r")
  try {
    const size = readSync(handle, byte, 0, Header.SIZE, 0)
    // Empty is what a first start leaves that stopped here.
    if (size === 0) return
    const isOurs = byte.readInt32BE(Header.APPLICATION) === Format.APPLICATION
    if (size === Header.SIZE && isOurs && byte[Header.LOG] === 1) return
  } finally {
    closeSync(handle)
  }
  throw corrupt(`${DataPath.STORE} is not a database of this version of Find3r.`)
}

const prepare = (database: Database) => {
  // Asked first: the settings below would already change a database of a newer version.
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
  if (!isNew && application !== Format.APPLICATION) throw corrupt(`${DataPath.STORE} is not a database of Find3r.`)
  if (!isNew && version !== Format.VERSION) {
    const detail = `${DataPath.STORE} was written by a newer version of Find3r.`
    throw new StoreError({ reason: StoreReason.NEWER, detail })
  }
  for (const text of setting) database.run(`PRAGMA ${text}`)
  return isNew
}

/** Needs the data directory held by `File`. Never deletes or replaces a database that it cannot read. */
export const StoreBunFrom = (directory: string) =>
  Layer.effect(
    Store,
    Effect.gen(function* () {
      const file = yield* File
      // SQLite would make it as open as the umask says. An existing file is left alone; only one that is missing is made.
      yield* file.modified(DataPath.STORE).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => file.create(DataPath.STORE, ""),
            onSome: () => Effect.void
          })
        ),
        Effect.catchIf(
          ({ reason }) => reason === FileReason.EXISTS,
          () => Effect.void
        ),
        Effect.mapError(({ detail }) => new StoreError({ reason: StoreReason.WRITE, detail }))
      )
      const path = join(resolve(directory), DataPath.STORE)
      yield* step(StoreReason.READ, () => inspect(path))
      const database = yield* Effect.acquireRelease(
        step(StoreReason.READ, () => new Database(path, { strict: true })),
        (held) => Effect.sync(() => held.close())
      )
      let fresh = yield* step(StoreReason.WRITE, () => prepare(database))

      const recordOf = () =>
        Schema.decodeUnknownSync(RecordRow)(database.query("SELECT record FROM vault").all())[0]?.record
      let putStatement: ReturnType<Database["query"]> | undefined
      const put = () =>
        (putStatement ??= database.query(
          "INSERT INTO remote (id, sealed) VALUES (?1, ?2) ON CONFLICT (id) DO UPDATE SET sealed = excluded.sealed"
        ))
      const begin = database.transaction((record: string, row: Parameters<Store["Service"]["begin"]>[1]) => {
        if (fresh) database.run(table)
        if (recordOf() !== undefined) {
          throw new StoreError({ reason: StoreReason.EXISTS, detail: "A vault record exists." })
        }
        database.query("INSERT INTO vault (id, record) VALUES (1, ?1)").run(record)
        for (const { id, sealed } of row) put().run(id, sealed)
      })
      const empty: ReadonlyArray<string> = []
      return Store.of({
        record: Effect.suspend(() =>
          fresh ? Effect.succeedNone : step(StoreReason.READ, () => Option.fromUndefinedOr(recordOf()))
        ),
        list: Effect.suspend(() =>
          fresh
            ? Effect.succeed(empty)
            : step(StoreReason.READ, () =>
                Schema.decodeUnknownSync(IdRow)(database.query("SELECT id FROM remote ORDER BY id").all()).map(
                  ({ id }) => id
                )
              )
        ),
        read: (id) =>
          Effect.suspend(() =>
            fresh
              ? Effect.succeedNone
              : step(StoreReason.READ, () => {
                  const found = database.query("SELECT id, sealed FROM remote WHERE id = ?1").all(id)
                  return Option.fromUndefinedOr(Schema.decodeUnknownSync(RemoteRow)(found)[0]?.sealed)
                })
          ),
        write: ({ id, sealed }) =>
          step(StoreReason.WRITE, () => {
            if (!fresh) return void put().run(id, sealed)
            database
              .transaction(() => {
                database.run(table)
                put().run(id, sealed)
              })
              .immediate()
            fresh = false
          }),
        remove: (id) =>
          Effect.suspend(() =>
            fresh
              ? Effect.void
              : step(StoreReason.WRITE, () => void database.query("DELETE FROM remote WHERE id = ?1").run(id))
          ),
        begin: (record, row) =>
          step(StoreReason.WRITE, () => {
            const made = fresh
            begin.immediate(record, row)
            if (made) fresh = false
          })
      })
    })
  )
