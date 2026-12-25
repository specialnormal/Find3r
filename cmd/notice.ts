import { Effect } from "effect"
import { Digest } from "effect/crypto"

/** What the notices file of a download says about one package that is inside it. */
export interface Package {
  readonly name: string
  readonly version: string
  /** The SPDX expression the package declares. Older crates write `/` for OR. */
  readonly license: string
  /** The package's own licence files. */
  readonly text: ReadonlyArray<string>
  /** Notices of code that was copied into it. They are printed too, and never stand for its own licence. */
  readonly other: ReadonlyArray<string>
}

interface LicenseText {
  /** The text speaks of "the above copyright notice", so a line that names a holder must stand before it. */
  readonly holder?: true
  /** The first and last words of the text. */
  readonly start: string
  readonly end: string
  /** SHA-256 of all words from start to end, one for each wording that somebody read and found complete. */
  readonly digest: ReadonlyArray<string>
}

const Permission = "permission to use copy modify and or distribute this software for any purpose"
const Redistribution = "redistribution and use in source and binary forms with or without modification"
const Damage = "possibility of such damage"
const Performance = "performance of this software"

/** Licences a download may contain. A text that stops early or says something else has another digest. */
const Known: Readonly<Record<string, LicenseText>> = {
  MIT: {
    holder: true,
    start: "permission is hereby granted free of charge to any person obtaining a copy of this software and",
    end: "dealings in the software",
    digest: [
      "0cf21bdfd1964a97a8615e128534845826afbc887edc95aa5c925cbf64386b5c",
      "74620107d78b567f655cb06d51f930a5e0e3cd3e1a2478bc7b860e678d8e447b"
    ]
  },
  "Apache-2.0": {
    start: "apache license version 2 0 january 2004",
    end: "end of terms and conditions",
    digest: [
      "f45538b138cf9aea39fa205de037a0bede8305e68281650e7ab809a8b3ebb2f0",
      "ed44d69699f98d45c0c3e52ef4574fb05d6045eb6e2cd0e5e3810f6177e87f84",
      "c080cdce98e413bcac68d524cb28767fc416cea952c05d961d0a5f2ea5fc1c8b"
    ]
  },
  "BSD-2-Clause": {
    holder: true,
    start: Redistribution,
    end: Damage,
    digest: [
      "a56fee4b2f66331ed54da4950ef9c9391453fd1490b4d8ea202bc29683bcbd30",
      "986c3c3199a93b916c8f2e0aeed57819bcbdcb2cd9d99902dcc9d74b53f93a74",
      "7be8178e4e9d0dea6ff4b04bd52bd086d7ea8386a5a6e09760df916bae5d42d2"
    ]
  },
  "BSD-3-Clause": {
    holder: true,
    start: Redistribution,
    end: Damage,
    digest: [
      "9b83d3dee0616d07b82a272dd9bf5134a9f402b750f5ee6188458073b0a32ff2",
      "b6ab7953b6c80a72261014244324a70663f1807fa212f52461b24c95eb16b4a9",
      "439b47ad2badc685d1f839d73c108dd2fc0f485a8fa1d8f722dc90570de9a0a9",
      "53075742228962c7ea381b8242c64602fa32e7b8f52facb6d13ee4f9c596ddfa"
    ]
  },
  ISC: {
    holder: true,
    start: Permission,
    end: Performance,
    digest: [
      "217da0747cec63a2e734185db11cbaa819bcd9e5b83cd12f812128fffe66e26a",
      "30fe7ddd14f7f6d7bce47da437bac0dc1a88496b90a9be0b1bad8404b114c011"
    ]
  },
  "0BSD": {
    holder: true,
    start: Permission,
    end: Performance,
    digest: ["25a274d52b3014d9bd64e0f3362fd279ac1655f163d5c518f6b9f6c43354802c"]
  },
  Zlib: {
    holder: true,
    start: "this software is provided as is without any express or implied warranty",
    end: "any source distribution",
    digest: ["1b8c5cd52eceb19ab0bc3cb40be110b1c0e7fa2671a3fe5866e59dd1502e69c7"]
  },
  Unlicense: {
    start: "this is free and unencumbered software released into the public domain",
    end: "unlicense org",
    digest: ["7a4d92cdb11d254973a073803be1148a5402f1b2ca67808cdb3ef78b596102cd"]
  },
  "CC0-1.0": {
    start: "cc0 1 0 universal",
    end: "this cc0 or use of the work",
    digest: [
      "97c87ab7d1a989cd78a0b7b5967a58c34bbd1314a77feb6a3e275a8be4646f53",
      "6f8df9c06a8f3bf51ea562e44534b67f371af081c3fabaa958ec0a6213e37674"
    ]
  },
  "Unicode-3.0": {
    holder: true,
    start: "permission is hereby granted free of charge to any person obtaining a copy of data files",
    end: "authorization of the copyright holder",
    digest: ["1e26d1f91c491decfd971c193fdd62fe5fa5c893dd926d79ef84c3e22d143a93"]
  }
}

/** Decided one by one: MPL-2.0 asks for the source of its own files, which crates.io keeps for this crate. */
const Exception: Readonly<Record<string, Readonly<Record<string, LicenseText>>>> = {
  "option-ext": {
    "MPL-2.0": {
      start: "mozilla public license version 2 0",
      end: "as defined by the mozilla public license v 2 0",
      digest: ["c66677549ac568d30f3d8f049adefa1f6924a4bb7082b9beeead320cb4ab2ff7"]
    }
  }
}

/** The words alone, so that line breaks, comment signs, quotes and case do not count. */
const wordOf = (text: string) =>
  (
    text
      .replace(/^[ \t]*(?:\/\/+|[#*;]+)/gm, "")
      .replaceAll("©", " copyright ")
      .toLowerCase()
      .replace(/['’]/g, "")
      .match(/[a-z0-9]+/g) ?? []
  ).join(" ")

const hexOf = Effect.fnUntraced(function* (text: string) {
  return yield* (yield* Digest.Digest).digestHex(Digest.sha256, new TextEncoder().encode(text))
})

/** A copyright line with a name in it. A year, a heading or a blank of the template is none. */
const Holder =
  /\bcopyright (?:(?:c|copyright|\d+) )*(?!(?:c|copyright|\d+|year|yyyy|name|fullname|holders?|owner|notice|and|all rights|(?:the )?\w+ licen[cs]e)\b)[a-z]/

/** The digest of the first text in `body` that begins like this licence. Undefined when a part of it is missing. */
const digestOf = Effect.fnUntraced(function* (body: string, { end, holder, start }: LicenseText) {
  const from = body.indexOf(start)
  const to = from < 0 || (holder && !Holder.test(body.slice(0, from))) ? -1 : body.indexOf(end, from)
  return to < 0 ? undefined : yield* hexOf(body.slice(from, to + end.length))
})

/** The licences whose complete text is in one of these texts. */
export const LicenseIn = Effect.fnUntraced(function* (
  text: ReadonlyArray<string>,
  known: Readonly<Record<string, LicenseText>> = Known
) {
  const found = new Set<string>()
  for (const body of text.map(wordOf)) {
    for (const [id, one] of Object.entries(known)) {
      const digest = yield* digestOf(body, one)
      if (digest !== undefined && one.digest.includes(digest)) found.add(id)
    }
  }
  return found
})

/**
 * Whether a file of a package holds the package's own licence. Such a file lies at the top. Deeper ones, and those named
 * after third parties or notices, speak for code that was copied into it.
 */
export const IsOwnText = (path: string) =>
  /^(un)?(licen[cs]e|copying|copyright)[^/]*$/i.test(path) && !/third|notice/i.test(path)

const flat = (text: string) =>
  text
    .replace(/^[ \t]*(?:\/\/|[#*])/gm, "")
    .replace(/\s+/g, " ")
    .trim()

/** `allowed` ignores the texts. `held` also wants the text, and is undefined for an expression nobody can read. */
interface Verdict {
  readonly allowed: boolean
  readonly held: boolean
}

const readExpression = (license: string, term: (id: string) => Verdict): Verdict | undefined => {
  const token = license.replaceAll("/", " OR ").match(/[()]|[^\s()]+/g) ?? []
  let at = 0
  const list = (word: string, next: () => Verdict | undefined, join: (left: Verdict, right: Verdict) => Verdict) => {
    let left = next()
    while (left && token[at] === word) {
      at++
      const right = next()
      left = right && join(left, right)
    }
    return left
  }
  const one = (): Verdict | undefined => {
    const word = token[at++]
    if (word === "(") {
      const inner = any()
      return token[at++] === ")" ? inner : undefined
    }
    if (word === undefined || [")", "OR", "AND", "WITH"].includes(word)) return
    if (token[at] !== "WITH") return term(word)
    at += 2
    return term(`${word} WITH ${token[at - 1] ?? ""}`)
  }
  const every = () =>
    list("AND", one, (left, right) => ({ allowed: left.allowed && right.allowed, held: left.held && right.held }))
  const any = (): Verdict | undefined =>
    list("OR", every, (left, right) => ({ allowed: left.allowed || right.allowed, held: left.held || right.held }))
  const verdict = any()
  return at === token.length ? verdict : undefined
}

/** Why a package may not be in a download, or undefined. */
export const LicenseProblem = Effect.fnUntraced(function* ({ license, name, text, version }: Package) {
  const known = { ...Known, ...Exception[name] }
  const own = yield* LicenseIn(text, known)
  const verdict = readExpression(license, (id) => ({ allowed: Object.hasOwn(known, id), held: own.has(id) }))
  if (!verdict?.allowed) return `${name} ${version} is under ${license || "no licence"}, which is not allowed.`
  if (!verdict.held) return `${name} ${version} has no complete text of its own for ${license}.`
})

/** Bun's notices are written by hand. They were read once, for this version, and may not change unseen. */
const BunNotice = {
  VERSION: "1.5.0",
  DIGEST: "35c0bf9452c622a803d035119b462669f24a0811f721d5e5611325e18fc82b19"
} as const

/** Why this file cannot stand for the Bun that builds the download, or undefined. */
export const BunProblem = Effect.fnUntraced(function* (version: string, text: string) {
  if (version !== BunNotice.VERSION) return `The notices were read for Bun ${BunNotice.VERSION}, not for ${version}.`
  if ((yield* hexOf(text)) !== BunNotice.DIGEST) return `The notices of Bun ${version} are not the ones that were read.`
})

const order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)
const rule = "-".repeat(80)

/** Lists the packages, then every text once with the packages it came from. */
export const NoticeOf = (title: string, list: ReadonlyArray<Package>): string => {
  const sorted = [...list].sort((left, right) => order(left.name, right.name) || order(left.version, right.version))
  const shared = new Map<string, { readonly text: string; readonly from: string[] }>()
  for (const { name, other, text, version } of sorted) {
    for (const one of [...text, ...other]) {
      const group = shared.get(flat(one)) ?? { text: one.replaceAll("\r\n", "\n").trim(), from: [] }
      if (!group.from.includes(`${name} ${version}`)) group.from.push(`${name} ${version}`)
      shared.set(flat(one), group)
    }
  }
  return [
    `${title}\n\n`,
    ...sorted.map(({ license, name, version }) => `${name} ${version}  ${license}\n`),
    ...Array.from(shared.values(), ({ from, text }) => `\n${rule}\n${from.join(", ")}\n${rule}\n\n${text}\n`)
  ].join("")
}

/** A path as Unix writes it, or one with a drive or a server as Windows does. */
const LocalPath = /\((?:\/|\\\\|[a-z]:[\\/])/i
/** A crate that Find3r had to change is still its author's. */
const PatchedPath = /[\\/]patch[\\/]/
const CrateLine = /^(\S+) v([^\s|]+)([^|]*)\|(.*?)(?: \(\*\))?$/

/** Reads `cargo tree --prefix none --format '{p}|{l}'`. A crate with a path beside it is Find3r's own,
 * unless it is a patched one. */
export const CrateOf = (list: string): ReadonlyArray<Omit<Package, "text" | "other">> => {
  const found = new Map<string, Omit<Package, "text" | "other">>()
  for (const line of list.split(/\r?\n/)) {
    const [, name, version, path, license = ""] = CrateLine.exec(line) ?? []
    const own = LocalPath.test(path ?? "") && !PatchedPath.test(path ?? "")
    if (name && version && !own) found.set(`${name} ${version}`, { name, version, license })
  }
  return [...found.values()]
}

/** A licence that stands in the first comment of a source file, or else the whole text. */
export const HeadOf = (text: string): string =>
  (/^\s*\/\*(.*?)\*\//s.exec(text)?.[1] ?? text)
    .replaceAll("\r\n", "\n")
    .replace(/^\*+ ?/gm, "")
    .trim()

/** The npm package folders that a bundle's input files lie in. */
export const FolderOf = (input: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(input.flatMap((path) => /^.*node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/.exec(path)?.[0] ?? []))
]

const Entity: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  copy: "©",
  nbsp: " "
}

/** Rust ships the notices of its standard library as a page. */
export const TextOf = (page: string): string =>
  page
    .replace(/<head>.*?<\/head>/s, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, decimal?: string, name?: string) =>
      name ? (Entity[name] ?? all) : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(decimal))
    )
    .replace(/\n\s*\n/g, "\n\n")
    .trim()
