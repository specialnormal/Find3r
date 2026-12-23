const Entity: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

/** One pass, so that `&amp;lt;` stays the text `&lt;`. What is no reference of XML stays as it is. */
const decodeXml = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi, (whole, hex?: string, decimal?: string, name?: string) => {
    if (name !== undefined) return Object.hasOwn(Entity, name) ? (Entity[name] ?? whole) : whole
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })

/**
 * The keys of a listing with `encoding-type=url`, readable and sorted. R2 leaves an apostrophe out of the percent
 * encoding and writes `&apos;`. This does not use the server's XML reader, whose mistakes it is there to find.
 */
export const ReadKeyList = (text: string): string[] =>
  Array.from(text.matchAll(/<Key>([^<]*)<\/Key>/g), ([, key = ""]) =>
    decodeURIComponent(decodeXml(key).replaceAll("+", "%20"))
  ).sort()
