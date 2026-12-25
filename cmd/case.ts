/**
 * The letters of JavaScript, for the service of Edge, which has none. Names are compared after `toLowerCase`, and a
 * download is held back when two names would fall on one file, so both helpers must map every letter alike.
 */
const CaseConfig = { LAST: 0x10ffff, SURROGATE: 0xd800, AFTER_SURROGATE: 0xe000, WIDE: 3 } as const

const scalar = () =>
  Array.from({ length: CaseConfig.LAST + 1 }, (_, code) => code).filter(
    (code) => code < CaseConfig.SURROGATE || code >= CaseConfig.AFTER_SURROGATE
  )

const hex = (code: number) => `0x${code.toString(16)}`

const table = (name: string, map: (letter: string) => string) => {
  const row = scalar().flatMap((code) => {
    const letter = String.fromCodePoint(code)
    const other = Array.from(map(letter), (one) => one.codePointAt(0) ?? 0)
    if (String.fromCodePoint(...other) === letter) return []
    const full = Array.from({ length: CaseConfig.WIDE }, (_, at) => other[at] ?? 0)
    return [`{${[code, ...full].map(hex).join(",")}}`]
  })
  return `static const uint32_t ${name}[][4] = {\n${row.join(",\n")}};\n`
}

const range = (name: string, holds: (letter: string) => boolean) => {
  const found: Array<[number, number]> = []
  for (const code of scalar()) {
    if (!holds(String.fromCodePoint(code))) continue
    const last = found.at(-1)
    if (last && last[1] === code - 1) last[1] = code
    else found.push([code, code])
  }
  return `static const uint32_t ${name}[][2] = {\n${found.map((pair) => `{${pair.map(hex).join(",")}}`).join(",\n")}};\n`
}

/** The C table that `edge/service/native/text.c` reads. */
export const CaseTable = () =>
  [
    "/* Written by `bun cmd/case.bun.ts` from the Unicode tables of Bun. */\n",
    table("lower_of", (letter) => letter.toLowerCase()),
    table("upper_of", (letter) => letter.toUpperCase()),
    // What decides whether a sigma stands at the end of a word.
    range("cased", (letter) => /\p{Cased}/u.test(letter)),
    range("ignorable", (letter) => /\p{Case_Ignorable}/u.test(letter))
  ].join("")

/** Every letter there is, each on a line of its own, through `map`. The tests of both helpers compare its sum. */
export const EveryLetter = (map: (letter: string) => string) =>
  scalar()
    .map((code) => `${map(String.fromCodePoint(code))}\n`)
    .join("")
