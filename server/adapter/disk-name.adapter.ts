// Lower, upper, lower is full case folding, which APFS uses: `ß` equals `SS` and both sigmas are one letter.
// Going letter by letter keeps a sigma's form from depending on its neighbours. APFS keeps the dotless i apart.
const foldLetter = (letter: string) => (letter === "\u0131" ? letter : letter.toLowerCase().toUpperCase().toLowerCase())

const fold = (name: string) => Array.from(name.normalize("NFD"), foldLetter).join("").normalize("NFD")

/** Names that one folder on the Mac's default disk cannot hold together. */
export const CollideName = (name: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> =>
  Array.from(Map.groupBy(name, fold).values()).filter((group) => group.length > 1)

/** True for a relative path with `/` separators that has no way up, no empty part and no NUL. */
export const IsPlainName = (name: string): boolean =>
  !name.includes("\0") && name.split("/").every((part) => part !== "" && part !== "." && part !== "..")
