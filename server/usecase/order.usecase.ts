import { Effect } from "effect"

const OrderConfig = {
  /** Rows sorted natively in one go. */
  RUN: 1_024,
  /** Steps between two turns of the event loop, about a millisecond of string comparisons. */
  SLICE: 8_192
} as const

/**
 * Text whose plain `<` order is Finder's order: numbers by value, no regard to case or accents, and Thai leading
 * vowels after their consonant. The name itself follows as a tie-break, so the order is total. Building it once per
 * page is what keeps a re-sort of 250,000 rows cheap; `Intl.Collator` would cost several times more per comparison.
 */
export const NaturalKey = (name: string): string => {
  // Most names are plain ASCII and skip the Unicode work.
  // oxlint-disable-next-line no-control-regex
  const plain = /^[\x20-\x7e]*$/.test(name)
  const text = plain
    ? name.toLowerCase()
    : name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f\u0e47-\u0e4e]/g, "")
        .replace(/([\u0e40-\u0e44])([\u0e01-\u0e2e])/g, "$2$1")
        .toLowerCase()
  // A digit run starts with "0" plus its length, so a longer number is greater. "0" keeps numbers before letters.
  const order = text.replace(/\d+/g, (run) => {
    const digit = run.replace(/^0+(?=\d)/, "")
    return `0${String.fromCharCode(0x30 + Math.min(digit.length, 0x1000))}${digit}`
  })
  return `${order}\u0000${name}`
}

/**
 * A stable merge sort of row numbers that gives the event loop a turn every few thousand steps, so a large listing
 * never blocks other requests. Reuses `index` as working space.
 */
export const SortIndex = Effect.fnUntraced(function* (
  index: Uint32Array,
  compare: (left: number, right: number) => number
) {
  const size = index.length
  for (let start = 0; start < size; start += OrderConfig.RUN) {
    const run = index.subarray(start, start + OrderConfig.RUN)
    run.set(Array.from(run).sort(compare))
    if (size > OrderConfig.RUN) yield* Effect.yieldNow
  }
  let from: Uint32Array = index
  let into: Uint32Array = new Uint32Array(size > OrderConfig.RUN ? size : 0)
  let step = 0
  for (let width = OrderConfig.RUN; width < size; width *= 2) {
    for (let start = 0; start < size; start += 2 * width) {
      const middle = Math.min(start + width, size)
      const end = Math.min(start + 2 * width, size)
      let left = start
      let right = middle
      for (let out = start; out < end; out++) {
        const first = from[left] ?? 0
        const second = from[right] ?? 0
        const useLeft = left < middle && (right >= end || compare(first, second) <= 0)
        into[out] = useLeft ? first : second
        if (useLeft) left++
        else right++
        if (++step % OrderConfig.SLICE === 0) yield* Effect.yieldNow
      }
    }
    ;[from, into] = [into, from]
  }
  return from
})
