import fs from "node:fs/promises"

import { Effect, Layer, Option, Redacted } from "effect"
import { SecureRandom } from "effect/crypto"

import { AppConfig, DataPath, EnvName, KeySourceName } from "@/shared/config/app.config"
import { HostName } from "@/shared/config/host.config"

import { CodeOf } from "./durable.bun.adapter"
import { File, FileReason } from "./file.adapter"
import { HostBun } from "./host.bun.adapter"
import { DecodeKeyText, EncodeKeyText, KeySize } from "./key-text.adapter"
import { KeyError, KeyReason, KeySource } from "./key.adapter"

export interface KeyBunOption {
  readonly masterKey: Option.Option<Redacted.Redacted<string>>
  readonly masterKeyFile: Option.Option<string>
  /** Whether a version before 0.4 may have left the key in the macOS Keychain or the Windows Credential Manager. */
  readonly keychain: boolean
  /** Another item than the app's own, for checks that must not touch the real key. */
  readonly keychainItem?: { readonly service: string; readonly name: string }
}

/** What the user knows the system's password store as. */
const store = {
  [HostName.POSIX]: { name: "The macOS Keychain", silent: "macOS asked for permission and got no answer." },
  [HostName.WINDOWS]: {
    name: "The Windows Credential Manager",
    silent: "The Windows Credential Manager did not answer."
  }
} as const satisfies Record<HostName, { readonly name: string; readonly silent: string }>
const { name: storeName, silent } = store[HostBun]

/** macOS may ask the user first. The question closes with this process, so an unattended start must give up. */
const KeychainWait = "60 seconds"

const failure = (source: KeySourceName, reason: KeyError["reason"], detail: string) =>
  new KeyError({ source, reason, detail })

const parse = Effect.fnUntraced(function* (source: KeySourceName, label: string, text: Option.Option<string>) {
  if (Option.isNone(text)) return Option.none()
  const key = DecodeKeyText(text.value)
  if (Option.isSome(key)) return key
  return yield* failure(source, KeyReason.INVALID, `${label} is not a ${KeySize}-byte key in base64 or hex.`)
})

const statusOf = (error: unknown) => /\(code: (-?\d+)\)/.exec(error instanceof Error ? error.message : "")?.[1]

const ask = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) =>
      failure(
        KeySourceName.KEYCHAIN,
        KeyReason.UNAVAILABLE,
        `${storeName} is unavailable (${statusOf(error) ?? CodeOf(error)}).`
      )
  }).pipe(
    Effect.timeoutOrElse({
      duration: KeychainWait,
      orElse: () => Effect.fail(failure(KeySourceName.KEYCHAIN, KeyReason.UNAVAILABLE, silent))
    })
  )

export const KeyBunFrom = ({ keychain, keychainItem, masterKey, masterKeyFile }: KeyBunOption) =>
  Layer.effect(
    KeySource,
    Effect.gen(function* () {
      const file = yield* File
      const item = keychainItem ?? { service: AppConfig.KEYCHAIN_SERVICE, name: AppConfig.KEYCHAIN_NAME }
      const { DATA_FILE, ENV, ENV_FILE, KEYCHAIN } = KeySourceName

      const readFile = (path: string) =>
        Effect.tryPromise({ try: () => fs.readFile(path, "utf8"), catch: CodeOf }).pipe(
          Effect.asSome,
          Effect.catch((code) =>
            code === "ENOENT"
              ? Effect.succeedNone
              : Effect.fail(failure(ENV_FILE, KeyReason.UNAVAILABLE, `${EnvName.MASTER_KEY_FILE}: ${code}`))
          )
        )
      const text: Record<KeySourceName, Effect.Effect<Option.Option<string>, KeyError>> = {
        [ENV_FILE]: Option.isSome(masterKeyFile) ? readFile(masterKeyFile.value) : Effect.succeedNone,
        [ENV]: Effect.succeed(Option.map(masterKey, Redacted.value)),
        [DATA_FILE]: Effect.mapError(file.read(DataPath.MASTER_KEY), ({ detail }) =>
          failure(DATA_FILE, KeyReason.UNAVAILABLE, detail)
        ),
        [KEYCHAIN]: keychain
          ? Effect.map(
              ask(() => Bun.secrets.get(item)),
              Option.fromNullOr
            )
          : Effect.fail(failure(KEYCHAIN, KeyReason.UNAVAILABLE, `${storeName} is not used here.`))
      }
      const label = {
        [ENV_FILE]: `The content of ${EnvName.MASTER_KEY_FILE}`,
        [ENV]: EnvName.MASTER_KEY,
        [DATA_FILE]: DataPath.MASTER_KEY,
        [KEYCHAIN]: `The key in ${storeName.replace("The", "the")}`
      } as const satisfies Record<KeySourceName, string>
      const read = (source: KeySourceName) =>
        Effect.flatMap(text[source], (found) => parse(source, label[source], found))

      const save = (value: string) =>
        Effect.mapError(file.create(DataPath.MASTER_KEY, `${value}\n`), ({ detail, reason }) =>
          failure(DATA_FILE, reason === FileReason.EXISTS ? KeyReason.REFUSED : KeyReason.UNAVAILABLE, detail)
        )
      const keep = Effect.fn("KeySource.keep")(function* (key: Redacted.Redacted<Uint8Array>) {
        const value = EncodeKeyText(key)
        if (Option.isNone(yield* read(DATA_FILE))) yield* save(value)
        const found = yield* read(DATA_FILE)
        if (Option.isSome(found) && EncodeKeyText(found.value) === value) return
        return yield* failure(DATA_FILE, KeyReason.REFUSED, `${DataPath.MASTER_KEY} holds another key.`)
      })

      return KeySource.of({
        supported: [
          ...(Option.isSome(masterKeyFile) ? [ENV_FILE] : []),
          ...(Option.isSome(masterKey) ? [ENV] : []),
          DATA_FILE
        ],
        read,
        keep,
        create: Effect.fn("KeySource.create")(function* (source) {
          if (source !== DATA_FILE) {
            return yield* failure(source, KeyReason.REFUSED, "Find3r makes keys in its data directory only.")
          }
          if (Option.isSome(yield* read(source))) return yield* failure(source, KeyReason.REFUSED, "A key exists.")
          const created = Redacted.make(yield* Effect.sync(() => SecureRandom.randomBytesUnsafe(KeySize)))
          yield* keep(created)
          return created
        })
      })
    })
  )
