import { expect, it } from "vitest"

import { ReadKeyList } from "./origin"

const page = (...key: ReadonlyArray<string>) =>
  `<ListBucketResult><EncodingType>url</EncodingType>${key.map((one) => `<Contents><Key>${one}</Key></Contents>`).join("")}</ListBucketResult>`

it("reads keys as R2, Amazon and Garage write an apostrophe", () => {
  const name = "odd/what? #1; 'x' \"y\".txt"
  expect(ReadKeyList(page("odd/what%3F+%231%3B+&apos;x&apos;+%22y%22.txt"))).toEqual([name])
  expect(ReadKeyList(page("odd/what%3F%20%231%3B%20%27x%27%20%22y%22.txt"))).toEqual([name])
  expect(ReadKeyList(page("odd/what%3F+%231%3B+&#39;x&#x27;+&quot;y&quot;.txt"))).toEqual([name])
})

it("decodes every reference once, before the percent encoding", () => {
  expect(ReadKeyList(page("&lt;&gt;&amp;&quot;&apos;&#3585;&#x1F98A;"))).toEqual(["<>&\"'ก🦊"])
  expect(ReadKeyList(page("&amp;apos;", "&amp;#39;", "%26apos%3B", "&#38;lt;"))).toEqual([
    "&#39;",
    "&apos;",
    "&apos;",
    "&lt;"
  ])
})

it("leaves what is no reference as it is, and sorts", () => {
  expect(ReadKeyList(page("b", "a&nbsp;", "&#x110000;", "&#0;"))).toEqual(["&#0;", "&#x110000;", "a&nbsp;", "b"])
  expect(ReadKeyList(page())).toEqual([])
})
