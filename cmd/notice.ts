/** What the notices file of a download says about one package that is inside it. */
export interface Package {
  readonly name: string
  readonly version: string
  /** The SPDX expression the package declares. Older crates write `/` for OR. */
  readonly license: string
  readonly text: ReadonlyArray<string>
}

/** Licences a download may contain, and words that only their text has. Spaces are single and case does not count. */
const LicenseText: Readonly<Record<string, RegExp>> = {
  MIT: /permission is hereby granted, free of charge, to any person obtaining a copy/i,
  "Apache-2.0": /apache license,? version 2\.0/i,
  "BSD-2-Clause": /redistribution and use in source and binary forms/i,
  "BSD-3-Clause":
    /redistribution and use in source and binary forms.* (?:neither the names? of|the names? of .* may not)/i,
  ISC: /permission to use, copy, modify, and(?:\/or)? distribute this software .* provided that the above copyright/i,
  "0BSD":
    /permission to use, copy, modify, and\/or distribute this software for any purpose with or without fee is hereby granted\./i,
  Zlib: /this software is provided ['‘"]as-is['’"], without any express or implied warranty/i,
  Unlicense: /this is free and unencumbered software released into the public domain/i,
  "CC0-1.0": /cc0 1\.0 universal/i,
  "Unicode-3.0": /unicode license v3/i,
  "Unicode-DFS-2016": /unicode data files and software/i
}

/** Decided one by one: MPL-2.0 asks for the source of its own files, which crates.io keeps for this crate. */
const Exception: Readonly<Record<string, Readonly<Record<string, RegExp>>>> = {
  "option-ext": { "MPL-2.0": /mozilla public license,? version 2\.0/i }
}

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
export const LicenseProblem = ({ license, name, text, version }: Package): string | undefined => {
  const pattern = new Map(Object.entries({ ...LicenseText, ...Exception[name] }))
  const body = text.map(flat)
  const verdict = readExpression(license, (id) => {
    const found = pattern.get(id)
    return { allowed: found !== undefined, held: found !== undefined && body.some((one) => found.test(one)) }
  })
  if (!verdict?.allowed) return `${name} ${version} is under ${license || "no licence"}, which is not allowed.`
  if (!verdict.held) return `${name} ${version} has no text for ${license}.`
}

const order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)
const rule = "-".repeat(80)

/** Lists the packages, then every text once with the packages it came from. */
export const NoticeOf = (title: string, list: ReadonlyArray<Package>): string => {
  const sorted = [...list].sort((left, right) => order(left.name, right.name) || order(left.version, right.version))
  const shared = new Map<string, { readonly text: string; readonly from: string[] }>()
  for (const { name, text, version } of sorted) {
    for (const one of text) {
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

const CrateLine = /^(\S+) v([^\s|]+)([^|]*)\|(.*?)(?: \(\*\))?$/

/** Reads `cargo tree --prefix none --format '{p}|{l}'`. A crate with a path beside it is Find3r's own. */
export const CrateOf = (list: string): ReadonlyArray<Omit<Package, "text">> => {
  const found = new Map<string, Omit<Package, "text">>()
  for (const line of list.split("\n")) {
    const [, name, version, path, license = ""] = CrateLine.exec(line) ?? []
    if (name && version && !path?.includes("(/")) found.set(`${name} ${version}`, { name, version, license })
  }
  return [...found.values()]
}

/** The npm package folders that a bundle's input files lie in. */
export const FolderOf = (input: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(input.flatMap((path) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path)?.[0] ?? []))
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
