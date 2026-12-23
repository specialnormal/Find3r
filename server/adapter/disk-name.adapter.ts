import { HostName } from "@/shared/config/host.config"

// Lower, upper, lower is full case folding, which APFS uses: `ß` equals `SS` and both sigmas are one letter.
// Going letter by letter keeps a sigma's form from depending on its neighbours. APFS keeps the dotless i apart.
const foldFull = (letter: string) => (letter === "\u0131" ? letter : letter.toLowerCase().toUpperCase().toLowerCase())

/**
 * NTFS maps single letters to upper case by a table of its own. Every letter in it leads back when it is lowered, which
 * `ß`, the dotless i and the final sigma do not.
 */
const foldPair = (letter: string) => {
  const upper = letter.toUpperCase()
  return upper.length === letter.length && upper.toLowerCase() === letter ? upper : letter
}

const fold = {
  [HostName.POSIX]: (name) => Array.from(name.normalize("NFD"), foldFull).join("").normalize("NFD"),
  [HostName.WINDOWS]: (name) => Array.from(name, foldPair).join("")
} as const satisfies Record<HostName, (name: string) => string>

/** The same text for names that one folder on this host's usual disk treats as one. */
export const FoldName = (name: string, host: HostName): string => fold[host](name)

/** Names that one folder on this host's usual disk cannot hold together. */
export const CollideName = (name: ReadonlyArray<string>, host: HostName): ReadonlyArray<ReadonlyArray<string>> =>
  Array.from(Map.groupBy(name, fold[host]).values()).filter((group) => group.length > 1)

// Windows opens the device for these, also with an extension and in every folder. The digits may be raised ones.
const device = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$) *(?:\.|$)/i

const fitPart = (part: string) => {
  if (part === "." || part === "..") return part
  const held = part
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0001-\u001f<>:"|?*\\]/g, "_")
    // Windows drops these at the end, so that the file would have another name than it was given.
    .replace(/[. ]+$/, (end) => "_".repeat(end.length))
  return device.test(held) ? `_${held}` : held
}

/**
 * The nearest name that this host can hold, part by part. It leaves alone what fits, and also what fits nowhere, such
 * as an empty part. Two names may become one, so look for collisions afterwards.
 */
export const FitName = (name: string, host: HostName): string =>
  host === HostName.WINDOWS ? name.split("/").map(fitPart).join("/") : name

/** True for a relative path with `/` separators that has no way up, no empty part, no NUL and nothing to fit. */
export const IsPlainName = (name: string, host: HostName): boolean =>
  !name.includes("\0") &&
  name.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
  FitName(name, host) === name
