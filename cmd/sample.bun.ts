import { deflateSync } from "node:zlib"

const encoder = new TextEncoder()
const text = (value: string) => new Uint8Array(encoder.encode(value))

/** Bytes that repeat nowhere near a part boundary, so a swapped or missing part changes the content. */
export const Pattern = (size: number, seed = 1) => {
  const word = new Uint32Array(Math.ceil(size / 4))
  let state = seed
  for (let index = 0; index < word.length; index++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    word[index] = state
  }
  return new Uint8Array(word.buffer, 0, size)
}

const png = (width: number, height: number, tint: number) => {
  const chunk = (name: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(name), data])
    const frame = Buffer.alloc(body.length + 8)
    frame.writeUInt32BE(data.length)
    body.copy(frame, 4)
    frame.writeUInt32BE(Bun.hash.crc32(body) >>> 0, body.length + 4)
    return frame
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width)
  head.writeUInt32BE(height, 4)
  head.set([8, 2], 8)
  const pixel = Buffer.alloc(height * (width * 3 + 1))
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixel.set([(x * 255) / width, (y * 255) / height, tint], y * (width * 3 + 1) + 1 + x * 3)
    }
  }
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", head),
      chunk("IDAT", deflateSync(pixel)),
      chunk("IEND", new Uint8Array())
    ])
  )
}

const pdf = () => {
  const draw = "BT /F1 28 Tf 72 720 Td (Find3r sample) Tj ET"
  const part = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${draw.length}>>stream\n${draw}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"
  ]
  let body = "%PDF-1.4\n"
  const offset = part.map((value, index) => {
    const start = body.length
    body += `${index + 1} 0 obj${value}endobj\n`
    return `${String(start).padStart(10, "0")} 00000 n \n`
  })
  return text(
    `${body}xref\n0 6\n0000000000 65535 f \n${offset.join("")}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${body.length}\n%%EOF`
  )
}

const plain = { "content-type": "text/plain" }
const log = text(Array.from({ length: 400 }, (_, line) => `${line} GET /health 200\n`).join(""))
// Below 255 bytes, the most one path segment may hold on a file system.
const thai = "รายงานการประชุมคณะกรรมการบริหารโครงการจัดเก็บเอกสารประจำปี ๒๕๖๙ (แก้ไข).txt"

/** What the test buckets hold, with keys as people read them. */
export const Sample = {
  /** Stored compressed, so its stored and readable bytes differ. */
  GZIP: { key: "log/app.log", plain: log },
  LARGE: { key: "video/large.bin", size: 24 * 1024 * 1024 },
  file: [
    { key: "log/app.log", body: Bun.gzipSync(log), header: { ...plain, "content-encoding": "gzip" } },
    { key: "video/large.bin", body: Pattern(24 * 1024 * 1024), header: { "content-type": "application/octet-stream" } },
    { key: "image/gradient.png", body: png(640, 400, 160), header: { "content-type": "image/png" } },
    { key: "image/small.png", body: png(16, 16, 40), header: { "content-type": "image/png" } },
    {
      key: "image/script.svg",
      body: text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      header: { "content-type": "image/svg+xml" }
    },
    { key: "page.html", body: text("<script>alert(1)</script>"), header: { "content-type": "text/html" } },
    { key: "document/sample.pdf", body: pdf(), header: { "content-type": "application/pdf" } },
    { key: "document/zero.txt", body: text(""), header: plain },
    { key: `document/${thai}`, body: text("สวัสดี\n"), header: plain },
    { key: "marker/", body: text(""), header: { "content-type": "application/x-directory" } },
    { key: "trip/2025/ชายหาด/วันแรก/ทะเล.txt", body: text("ทะเล\n"), header: plain },
    { key: "trip/2025/ชายหาด/note.txt", body: text("note\n"), header: { ...plain, "x-amz-meta-author": "find3r" } },
    { key: "trip/2024/mountain/map.txt", body: text("map\n"), header: plain },
    { key: "odd/a+b & c=d.txt", body: text("plus\n"), header: plain },
    { key: "odd/100%.txt", body: text("percent\n"), header: plain },
    // Reads as an encoded "A". Decoding it once too often reaches the next object instead.
    { key: "odd/%41.txt", body: text("escaped\n"), header: plain },
    { key: "odd/A.txt", body: text("letter\n"), header: plain },
    { key: "odd/what? #1; 'x' \"y\".txt", body: text("quote\n"), header: plain },
    { key: "odd/ leading and trailing ", body: text("space\n"), header: plain },
    { key: "odd/🦊 <b>bold</b>.txt", body: text("fox\n"), header: plain },
    { key: "odd/caf\u00e9.txt", body: text("composed\n"), header: plain },
    { key: "odd/cafe\u0301.txt", body: text("decomposed\n"), header: plain },
    { key: "odd//double.txt", body: text("double\n"), header: plain }
  ]
} as const
