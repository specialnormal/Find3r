import { Context, Data, Effect, Layer, Option, Predicate, Schedule, Stream, type Duration } from "effect"

import { S3, S3Error, type ListObjectInput, type S3Interface } from "@/server/adapter/s3.adapter"
import { ReadXml, XmlFault, type XmlNode } from "@/server/adapter/xml.adapter"
import type { Connection } from "@/server/entity/connection.entity"
import type { ObjectAddress, UploadAddress } from "@/server/entity/object.entity"
import { ProviderReason } from "@/shared/config/error.config"
import { ListingLimit } from "@/shared/config/listing.config"
import { CanonicalKey, EncodeKey, KeyPrefix, ObjectKey, type BucketName, type FolderPrefix } from "@/shared/dto/key.dto"

/** The message is safe to print. */
export class FenceError extends Data.TaggedError("FenceError")<{ readonly message: string }> {}

/** An unfinished multipart upload, with its whole key. */
export interface OpenUpload {
  readonly key: ObjectKey
  readonly uploadId: string
}

export interface FenceOption {
  readonly prefix: FolderPrefix
  /** The one bucket of each server, by endpoint. */
  readonly bucket: ReadonlyMap<string, BucketName>
  /** Every open upload below a prefix. The app itself never lists them, so the S3 adapter cannot. */
  readonly listUpload: (
    connection: Connection,
    bucket: BucketName,
    prefix: FolderPrefix
  ) => Effect.Effect<ReadonlyArray<OpenUpload>, unknown>
  /** How long a write without an answer may still arrive at the provider. */
  readonly settle: Duration.Input
}

export interface FenceInterface {
  /**
   * Looks at what is below the prefix before anything is written, and answers with it. Nothing of it is ever changed.
   * Until this succeeds, the server is read-only. It fails when the key may not list, since a sweep could not then
   * prove anything.
   */
  readonly open: (connection: Connection) => Effect.Effect<ReadonlyArray<string>, FenceError>
  /** Another client's write of this key, given without the prefix, under the rules of the fence. */
  readonly write: <A, E>(
    connection: Connection,
    key: ObjectKey,
    effect: Effect.Effect<A, E>
  ) => Effect.Effect<A, E | S3Error>
  /**
   * Refuses every later write on this server, removes the objects and uploads made through the fence, and looks again.
   * Answers with what is left below the prefix. What it did not make it names and leaves alone.
   */
  readonly sweep: (connection: Connection) => Effect.Effect<ReadonlyArray<string>>
}

/** Knows everything that was written through `FenceFrom`, also when the answer to the write was lost. */
export class Fence extends Context.Service<Fence, FenceInterface>()("find3r/Fence") {}

interface Made {
  /** What was there first, objects by key and uploads by id. */
  readonly before: ReadonlySet<string>
  readonly object: Set<ObjectKey>
  /** Keys for which an upload was asked, noted before the request. Its id may never have arrived. */
  readonly attempt: Set<ObjectKey>
  readonly upload: Map<string, UploadAddress>
  lost: boolean
  shut: boolean
}

/** Removing twice is safe, so a clean-up tries again whatever the failure was. */
const again = <A>(effect: Effect.Effect<A, S3Error>) =>
  Effect.retry(effect, { schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered), times: 3 })

/** Whether the provider may have done, or may still do, what it was asked. */
const isLost = (error: unknown) =>
  error instanceof S3Error ? error.reason === ProviderReason.TIMEOUT : !Predicate.hasProperty(error, "status")

/**
 * An S3 that believes a prefix is the whole bucket. Each server has one bucket; any other bucket or server is refused
 * without a request. Bucket names are never asked for, since other buckets are nobody's business here.
 *
 * A write that began is always waited for, at most a minute, so that closing the scope of whoever writes leaves no
 * request on its way. Close it first, then sweep.
 */
export const FenceFrom = ({ bucket, listUpload, prefix, settle }: FenceOption) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const s3 = yield* S3
      const known = new Map<string, Made>()

      const into = <A extends ObjectAddress>(address: A): A => ({
        ...address,
        key: ObjectKey.make(`${prefix}${address.key}`)
      })
      const outOf = <A extends { readonly key: ObjectKey }>(entry: A): A => ({ ...entry, key: bare(entry.key) })
      const bare = (key: ObjectKey) => ObjectKey.make(key.slice(prefix.length))

      const refused = (operation: string, note: string) =>
        new S3Error({ operation, reason: ProviderReason.ACCESS_DENIED, detail: `${operation} failed: ${note}` })
      const within = <A, R>(
        operation: keyof S3Interface,
        connection: Connection,
        name: ReadonlyArray<BucketName>,
        effect: Effect.Effect<A, S3Error, R>
      ): Effect.Effect<A, S3Error, R> => {
        const own = bucket.get(connection.endpoint)
        return own !== undefined && name.every((one) => one === own)
          ? effect
          : Effect.fail(refused(operation, "outside the fence"))
      }

      /** Runs one change to the end, once it is certain that it touches nothing that was there before. */
      const change = <A, E>(
        operation: string,
        connection: Connection,
        name: string,
        effect: (made: Made) => Effect.Effect<A, E>
      ): Effect.Effect<A, E | S3Error> =>
        Effect.suspend(() => {
          const made = known.get(connection.endpoint)
          if (!made || made.shut) return Effect.fail(refused(operation, "the fence is not open"))
          if (made.before.has(name)) return Effect.fail(refused(operation, "this was there before"))
          return Effect.interruptible(effect(made)).pipe(
            Effect.timeoutOrElse({
              duration: "1 minute",
              orElse: () =>
                Effect.fail(
                  new S3Error({
                    operation,
                    reason: ProviderReason.TIMEOUT,
                    detail: `${operation} failed: no answer in time`
                  })
                )
            }),
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (isLost(error)) made.lost = true
              })
            )
          )
        }).pipe(Effect.uninterruptible)

      /** Notes the object before the request, because a write may happen although its answer never comes. */
      const store = <A, E>(
        operation: string,
        connection: Connection,
        key: ObjectKey,
        effect: Effect.Effect<A, E>
      ): Effect.Effect<A, E | S3Error> =>
        change(operation, connection, key, (made) => {
          const fresh = !made.object.has(key)
          made.object.add(key)
          return Effect.tapError(effect, (error) =>
            Effect.sync(() => {
              // Somebody else's object is there, so ours is not.
              const other = error instanceof S3Error && error.reason === ProviderReason.PRECONDITION_FAILED
              if (other && fresh) made.object.delete(key)
            })
          )
        })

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
        listPart: (connection, input) =>
          within("listPart", connection, [input.bucket], s3.listPart(connection, into(input))),
        putObject: (connection, input) =>
          within(
            "putObject",
            connection,
            [input.bucket],
            store("putObject", connection, input.key, s3.putObject(connection, into(input)))
          ),
        copyObject: (connection, { source, target, ...input }) =>
          within(
            "copyObject",
            connection,
            [source.bucket, target.bucket],
            store(
              "copyObject",
              connection,
              target.key,
              s3.copyObject(connection, { ...input, source: into(source), target: into(target) })
            )
          ),
        deleteObject: (connection, input) =>
          within(
            "deleteObject",
            connection,
            [input.bucket],
            change("deleteObject", connection, input.key, () => s3.deleteObject(connection, into(input)))
          ),
        createUpload: (connection, input) =>
          within(
            "createUpload",
            connection,
            [input.bucket],
            // An upload changes no object. That comes with its completion.
            change("createUpload", connection, input.key, (made) => {
              made.attempt.add(input.key)
              return Effect.map(s3.createUpload(connection, into(input)), (upload) => {
                made.upload.set(upload.uploadId, upload)
                return outOf(upload)
              })
            })
          ),
        uploadPart: (connection, input) =>
          within(
            "uploadPart",
            connection,
            [input.bucket],
            change("uploadPart", connection, input.uploadId, () => s3.uploadPart(connection, into(input)))
          ),
        copyPart: (connection, { source, target, ...input }) =>
          within(
            "copyPart",
            connection,
            [source.bucket, target.bucket],
            change("copyPart", connection, target.uploadId, () =>
              s3.copyPart(connection, { ...input, source: into(source), target: into(target) })
            )
          ),
        completeUpload: (connection, input) =>
          within(
            "completeUpload",
            connection,
            [input.bucket],
            store("completeUpload", connection, input.key, s3.completeUpload(connection, into(input)))
          ),
        abortUpload: (connection, input) =>
          within(
            "abortUpload",
            connection,
            [input.bucket],
            change("abortUpload", connection, input.uploadId, () => s3.abortUpload(connection, into(input)))
          )
      }

      const allObject = (connection: Connection, own: BucketName) =>
        Stream.paginate(undefined, (cursor: string | undefined) =>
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
      const allUpload = (connection: Connection, own: BucketName) =>
        listUpload(connection, own, prefix).pipe(
          Effect.retry({ schedule: Schedule.spaced("300 millis"), times: 2 }),
          Effect.filterOrFail(
            (found) => found.every(({ key }) => key.startsWith(prefix)),
            () => new FenceError({ message: "The provider ignored the prefix of a listing." })
          )
        )

      const open: FenceInterface["open"] = Effect.fnUntraced(function* (connection) {
        const own = bucket.get(connection.endpoint)
        if (own === undefined) return yield* new FenceError({ message: "This server is outside the fence." })
        const denied = (what: string) => () =>
          new FenceError({
            message: `The key cannot list ${what}, so a clean-up could not be proven. Nothing was written.`
          })
        const object = yield* Effect.mapError(allObject(connection, own), denied("objects"))
        const upload = yield* Effect.mapError(allUpload(connection, own), denied("open uploads"))
        known.set(connection.endpoint, {
          before: new Set([...object, ...upload.map(({ uploadId }) => uploadId)]),
          object: new Set(),
          attempt: new Set(),
          upload: new Map(),
          lost: false,
          shut: false
        })
        return [...object.map((key) => `object ${key}`), ...upload.map(({ key }) => `upload ${bare(key)}`)]
      })

      /** One round: remove what is ours, then list what is there. */
      const round = Effect.fnUntraced(function* (connection: Connection, own: BucketName, made: Made) {
        const strange = <A>(found: ReadonlyArray<A>, name: (one: A) => string) =>
          found.filter((one) => !made.before.has(name(one)))
        const [object, upload] = [allObject(connection, own), allUpload(connection, own)]

        const listed = yield* Effect.orElseSucceed(upload, () => [])
        const ours = new Map([
          ...made.upload,
          ...strange(listed, ({ uploadId }) => uploadId)
            .filter(({ key }) => made.attempt.has(bare(key)))
            .map((one) => [one.uploadId, { ...one, bucket: own }] as const)
        ])
        yield* Effect.forEach(ours.values(), (one) => Effect.ignore(again(s3.abortUpload(connection, one))), {
          concurrency: 4,
          discard: true
        })
        const present = yield* Effect.orElseSucceed(object, () => [...made.object])
        yield* Effect.forEach(
          present.filter((key) => made.object.has(key)),
          (key) => Effect.ignore(again(s3.deleteObject(connection, into({ bucket: own, key })))),
          { concurrency: 4, discard: true }
        )

        return [
          ...(yield* object.pipe(
            Effect.map((found) => strange(found, (key) => key).map((key) => `object ${key}`)),
            Effect.orElseSucceed(() => ["perhaps objects, because they cannot be listed"])
          )),
          ...(yield* upload.pipe(
            Effect.map((found) => strange(found, ({ uploadId }) => uploadId).map(({ key }) => `upload ${bare(key)}`)),
            Effect.orElseSucceed(() => ["perhaps open uploads, because they cannot be listed"])
          ))
        ]
      })

      const sweep = Effect.fnUntraced(function* (connection: Connection) {
        const own = bucket.get(connection.endpoint)
        const made = known.get(connection.endpoint)
        if (own === undefined || !made) return []
        made.shut = true
        const left = yield* round(connection, own, made)
        if (!made.lost) return left
        // A request without an answer may be late rather than gone.
        yield* Effect.sleep(settle)
        return yield* round(connection, own, made)
      })

      return Context.make(S3, S3.of(fenced)).pipe(
        Context.add(
          Fence,
          Fence.of({ open, write: (connection, key, effect) => store("write", connection, key, effect), sweep })
        )
      )
    })
  )

const textOf = (node: XmlNode, name: string) => node.child.find((child) => child.name === name)?.text

/** One page of `ListMultipartUploads`, and the markers that ask for the next one. */
export const ReadOpenUpload = Effect.fnUntraced(function* (text: string) {
  const root = yield* ReadXml(text)
  if (root.name !== "ListMultipartUploadsResult") return yield* new XmlFault({ detail: "not a list of uploads" })
  const canonical = textOf(root, "EncodingType") === "url" ? CanonicalKey : EncodeKey
  const upload: OpenUpload[] = []
  for (const node of root.child.filter(({ name }) => name === "Upload")) {
    const [key, uploadId] = [textOf(node, "Key"), textOf(node, "UploadId")]
    if (!key || !uploadId) return yield* new XmlFault({ detail: "an upload without its key or id" })
    upload.push({ key: ObjectKey.make(canonical(key)), uploadId })
  }
  const truncated = textOf(root, "IsTruncated")
  if (truncated === "false") return { upload, next: undefined }
  if (truncated !== "true") return yield* new XmlFault({ detail: "a list of uploads that may not be complete" })
  const marker = textOf(root, "NextKeyMarker")
  if (!marker) return yield* new XmlFault({ detail: "a truncated list of uploads without a marker" })
  const key = textOf(root, "EncodingType") === "url" ? decodeURIComponent(marker.replaceAll("+", "%20")) : marker
  return { upload, next: { key, uploadId: textOf(root, "NextUploadIdMarker") ?? "" } }
})
