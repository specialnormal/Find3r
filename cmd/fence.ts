import { Context, Effect, Layer, Option, Schedule, Stream } from "effect"

import { S3, S3Error, type ListObjectInput, type S3Interface } from "@/server/adapter/s3.adapter"
import type { Connection } from "@/server/entity/connection.entity"
import type { ObjectAddress } from "@/server/entity/object.entity"
import { ProviderReason } from "@/shared/config/error.config"
import { ListingLimit } from "@/shared/config/listing.config"
import { KeyPrefix, ObjectKey, type BucketName, type FolderPrefix } from "@/shared/dto/key.dto"

export interface FenceInterface {
  /** Adds a key, without the prefix, that another client is about to write below the prefix. */
  readonly note: (connection: Connection, key: ObjectKey) => Effect.Effect<void>
  /**
   * Deletes the objects and aborts the uploads made through the fence on this server, then looks again. Answers with
   * what is left below the prefix. What it did not make it names and leaves alone.
   */
  readonly sweep: (connection: Connection) => Effect.Effect<ReadonlyArray<string>>
}

/** Knows everything that was written through `FenceFrom`, also when the answer to the write was lost. */
export class Fence extends Context.Service<Fence, FenceInterface>()("find3r/Fence") {}

interface Made {
  readonly object: Set<ObjectKey>
  readonly upload: Map<string, ObjectAddress & { readonly uploadId: string }>
}

/** Removing twice is safe. A refusal stays one, so only other failures are tried again. */
const again = <A>(effect: Effect.Effect<A, S3Error>) =>
  Effect.retry(effect, {
    schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered),
    times: 3,
    while: ({ reason }) => reason !== ProviderReason.ACCESS_DENIED
  })

/**
 * An S3 that believes a prefix is the whole bucket. Each server has one bucket, by endpoint; any other bucket or
 * server is refused without a request. Bucket names are never asked for, since other buckets are nobody's business
 * here.
 */
export const FenceFrom = (prefix: FolderPrefix, bucket: ReadonlyMap<string, BucketName>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const s3 = yield* S3
      const known = new Map<string, Made>()
      const madeOn = ({ endpoint }: Connection) => {
        const found = known.get(endpoint) ?? { object: new Set(), upload: new Map() }
        known.set(endpoint, found)
        return found
      }

      const into = <A extends ObjectAddress>(address: A): A => ({
        ...address,
        key: ObjectKey.make(`${prefix}${address.key}`)
      })
      const outOf = <A extends { readonly key: ObjectKey }>(entry: A): A => ({ ...entry, key: bare(entry.key) })
      const bare = (key: ObjectKey) => ObjectKey.make(key.slice(prefix.length))

      const within = <A, R>(
        operation: keyof S3Interface,
        connection: Connection,
        name: ReadonlyArray<BucketName>,
        effect: Effect.Effect<A, S3Error, R>
      ): Effect.Effect<A, S3Error, R> => {
        const own = bucket.get(connection.endpoint)
        const detail = `${operation} failed: outside the fence`
        return own !== undefined && name.every((one) => one === own)
          ? effect
          : Effect.fail(new S3Error({ operation, reason: ProviderReason.ACCESS_DENIED, detail }))
      }

      const listObject = (connection: Connection, input: ListObjectInput) =>
        s3.listObject(connection, { ...input, prefix: KeyPrefix.make(`${prefix}${input.prefix}`) }).pipe(
          Effect.filterOrFail(
            ({ folder, object }) => [...folder, ...object.map(({ key }) => key)].every((key) => key.startsWith(prefix)),
            () =>
              new S3Error({
                operation: "listObject",
                reason: ProviderReason.PROTOCOL,
                detail: "listObject failed: the provider ignored the prefix"
              })
          ),
          Effect.map((page) => ({ ...page, object: page.object.map(outOf), folder: page.folder.map(bare) }))
        )

      /** Before the request, because a write may happen although its answer never comes. */
      const record = (connection: Connection, key: ObjectKey) =>
        Effect.sync(() => {
          madeOn(connection).object.add(key)
        })

      const fenced: S3Interface = {
        listBucket: (connection) => {
          const own = bucket.get(connection.endpoint)
          return within(
            "listBucket",
            connection,
            [],
            Effect.succeed(own ? [{ name: own, createdEpoch: Option.none() }] : [])
          )
        },
        headBucket: (connection, name) => within("headBucket", connection, [name], s3.headBucket(connection, name)),
        listObject: (connection, input) =>
          within("listObject", connection, [input.bucket], listObject(connection, input)),
        headObject: (connection, input) =>
          within("headObject", connection, [input.bucket], s3.headObject(connection, into(input))).pipe(
            Effect.map(outOf)
          ),
        getObject: (connection, input) =>
          within("getObject", connection, [input.bucket], s3.getObject(connection, into(input))).pipe(
            Effect.map((found) => ({ ...found, head: outOf(found.head) }))
          ),
        putObject: (connection, input) =>
          within(
            "putObject",
            connection,
            [input.bucket],
            Effect.andThen(record(connection, input.key), s3.putObject(connection, into(input)))
          ),
        copyObject: (connection, { source, target, ...input }) =>
          within(
            "copyObject",
            connection,
            [source.bucket, target.bucket],
            Effect.andThen(
              record(connection, target.key),
              s3.copyObject(connection, { ...input, source: into(source), target: into(target) })
            )
          ),
        deleteObject: (connection, input) =>
          within("deleteObject", connection, [input.bucket], s3.deleteObject(connection, into(input))),
        createUpload: (connection, input) =>
          within(
            "createUpload",
            connection,
            [input.bucket],
            Effect.andThen(record(connection, input.key), s3.createUpload(connection, into(input)))
          ).pipe(
            Effect.map(outOf),
            Effect.tap((upload) => Effect.sync(() => madeOn(connection).upload.set(upload.uploadId, upload))),
            // An interruption between the answer and the note would lose the upload.
            Effect.uninterruptible
          ),
        uploadPart: (connection, input) =>
          within("uploadPart", connection, [input.bucket], s3.uploadPart(connection, into(input))),
        copyPart: (connection, { source, target, ...input }) =>
          within(
            "copyPart",
            connection,
            [source.bucket, target.bucket],
            s3.copyPart(connection, { ...input, source: into(source), target: into(target) })
          ),
        listPart: (connection, input) =>
          within("listPart", connection, [input.bucket], s3.listPart(connection, into(input))),
        completeUpload: (connection, input) =>
          within("completeUpload", connection, [input.bucket], s3.completeUpload(connection, into(input))),
        abortUpload: (connection, input) =>
          within("abortUpload", connection, [input.bucket], s3.abortUpload(connection, into(input)))
      }

      const sweep = Effect.fnUntraced(function* (connection: Connection) {
        const own = bucket.get(connection.endpoint)
        if (own === undefined) return []
        const made = madeOn(connection)
        const all = Stream.paginate(undefined, (cursor: string | undefined) =>
          Effect.map(
            listObject(connection, {
              bucket: own,
              prefix: KeyPrefix.make(""),
              delimiter: false,
              limit: ListingLimit.PAGE,
              ...(cursor === undefined ? {} : { cursor })
            }),
            (page) => [page.object.map(({ key }) => key), page.cursor] as const
          )
        ).pipe(Stream.runCollect, again)

        yield* Effect.forEach(
          made.upload.values(),
          (upload) => Effect.ignore(again(s3.abortUpload(connection, into(upload)))),
          { concurrency: 4, discard: true }
        )
        // A bucket with versions keeps a marker for each delete, so absent keys are left out when they are known.
        const present = yield* Effect.orElseSucceed(all, () => [...made.object])
        yield* Effect.forEach(
          present.filter((key) => made.object.has(key)),
          (key) => Effect.ignore(again(s3.deleteObject(connection, into({ bucket: own, key })))),
          { concurrency: 4, discard: true }
        )

        const object = yield* all.pipe(
          Effect.map((key) => key.map((one) => `object ${one}`)),
          Effect.orElseSucceed(() => ["anything, because the listing failed"])
        )
        const upload = yield* Effect.forEach(
          made.upload.values(),
          (one) =>
            s3.listPart(connection, into(one)).pipe(
              Effect.as([`upload ${one.key}`]),
              Effect.catch(({ reason }) =>
                Effect.succeed(reason === ProviderReason.NO_SUCH_UPLOAD ? [] : [`upload ${one.key}, perhaps`])
              )
            ),
          { concurrency: 4 }
        )
        return [...object, ...upload.flat()]
      })

      return Context.make(S3, S3.of(fenced)).pipe(Context.add(Fence, Fence.of({ note: record, sweep })))
    })
  )
