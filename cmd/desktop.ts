import { createPrivateKey, createPublicKey, sign } from "node:crypto"

import { Effect, Redacted, Schema } from "effect"

import { Archive, ArchiveName } from "@/shared/config/update.config"
import type { ValueOf } from "@/shared/config/value.config"

export const DesktopChannel = { MAIN: "main", EDGE: "edge" } as const
export type DesktopChannel = ValueOf<typeof DesktopChannel>

const hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const packageFile = Schema.Struct({
  name: Schema.String,
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 512 * 1024 * 1024 })),
  sha256: hash
})

export const DesktopBuild = Schema.Struct({
  channel: Schema.Enum(DesktopChannel),
  version: Schema.String.check(Schema.isMaxLength(64)),
  sequence: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 ** 32 - 1 })),
  commit: hash,
  windows: Schema.Boolean,
  files: Schema.Array(packageFile).check(Schema.isBetweenLength(1, 3)),
  sums: Schema.String,
  release: Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.Boolean,
    prerelease: Schema.Boolean,
    assets: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        size: Schema.Int,
        digest: Schema.NullOr(Schema.String),
        state: Schema.String
      })
    )
  })
})

class Refused extends Schema.TaggedError<Refused>()("Refused", { message: Schema.String }) {}

/** Only this exact string is signed. The installed app verifies the bytes before decoding the inner document. */
export const DesktopFeed = Effect.fnUntraced(function* (
  input: unknown,
  secret: Redacted.Redacted<string>,
  pin: string
) {
  const build = yield* Schema.decodeUnknownEffect(DesktopBuild)(input)
  const { channel, version, sequence, commit, files, release } = build
  const edge = channel === DesktopChannel.EDGE
  const label = edge ? /^\d+\.\d+\.\d+-edge\.\d+$/ : /^\d+\.\d+\.\d+$/
  const tag = edge
    ? /^edge-\d{8}-[a-f0-9]{7}$/.test(release.tag_name) && release.tag_name.endsWith(commit.slice(0, 7))
    : release.tag_name === `v${version}`
  if (!label.test(version) || !tag || release.draft || release.prerelease !== edge) {
    return yield* new Refused({ message: "Expected a public release of the requested channel and commit." })
  }
  const expected = edge
    ? [
        `Find3r-Edge-${version}-macos-arm64.zip`,
        `Find3r-Edge-${version}-windows-x64.zip`,
        `find3r-edge-${version}-linux-x64.tar.gz`
      ]
    : [ArchiveName[Archive.MAC](version), ...(build.windows ? [ArchiveName[Archive.WINDOWS](version)] : [])]
  const sums = build.sums.split("\n")
  if (files.length !== expected.length || !expected.every((name) => files.some((file) => file.name === name))) {
    return yield* new Refused({ message: "The desktop package list is incomplete or unexpected." })
  }
  for (const { name, size, sha256 } of files) {
    const matches = release.assets.filter((asset) => asset.name === name)
    const asset = matches[0]
    const lines = sums.filter((line) => line.endsWith(`  ${name}`))
    if (
      matches.length !== 1 ||
      asset?.state !== "uploaded" ||
      asset.size !== size ||
      asset.digest !== `sha256:${sha256}` ||
      lines.length !== 1 ||
      lines[0] !== `${sha256}  ${name}`
    ) {
      return yield* new Refused({ message: `The public asset, SHA256SUMS and run artifact disagree for ${name}.` })
    }
  }
  const payload = JSON.stringify({ format: 1, channel, version, sequence, commit, tag: release.tag_name, files })
  return yield* Effect.try({
    try: () => {
      const key = createPrivateKey(Redacted.value(secret))
      const publicKey = createPublicKey(key).export({ type: "spki", format: "der" })
      if (key.asymmetricKeyType !== "ed25519" || publicKey.subarray(-32).toString("hex") !== pin) {
        throw new Error("Wrong signing key")
      }
      return { payload, signature: sign(null, Buffer.from(payload), key).toString("hex") }
    },
    catch: () => new Refused({ message: "The signing key does not match the installed app." })
  })
})
