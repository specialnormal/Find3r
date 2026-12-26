import { expect, it } from "vitest"

import { DefectToFault } from "./fault.mapper"

const page = { build: "0123456789abcdef", script: "http://nas.local:8080/main.js" }
const thrown = (error: Error, stack: string) => Object.assign(error, { stack })
const place = [
  { line: 1, column: 20 },
  { line: 1, column: 300 }
]

it("reads the places of every browser, and nothing else", () => {
  const chrome = [
    "TypeError: salary.xlsx",
    `    at a (${page.script}:1:20)`,
    "    at b (chrome-extension://abc/main.js:1:9)",
    `    at ${page.script}:1:300`,
    "    at new Promise (<anonymous>)"
  ]
  const other = [`a@${page.script}:1:20`, "b@moz-extension://abc/main.js:1:9", `@${page.script}:1:300`, "[native code]"]
  for (const stack of [chrome, other]) {
    expect(DefectToFault(thrown(new TypeError("salary.xlsx"), stack.join("\n")), page)).toEqual({
      build: page.build,
      type: "TypeError",
      place
    })
  }
})

it("is not fooled by a message, and gives an unknown kind no name", () => {
  const message = `a\n    at x (${page.script}:9:9)`
  const error = thrown(new Error(message), `@salary/a: ${message}\n    at a (${page.script}:1:20)`)
  error.name = "salary"
  expect(DefectToFault(error, page)).toEqual({ build: page.build, type: "Error", place: [place[0]] })
})

it("does not take a place for the message, in browsers whose stack begins without one", () => {
  for (const message of ["main.js", "http", "1", "nas.local"]) {
    for (const stack of [`a@${page.script}:1:20`, `${page.script}:1:20`]) {
      expect(DefectToFault(thrown(new Error(message), stack), page)?.place).toEqual([place[0]])
    }
  }
})

it("says nothing of what is not ours or cannot be read", () => {
  const own = thrown(new Error("a"), `Error: a\n    at a (${page.script}:1:20)`)
  expect(DefectToFault(own, { ...page, build: "" })).toBeUndefined()
  expect(DefectToFault(thrown(new Error("a"), "Error: a\n    at https://ads.test/main.js:1:2"), page)).toBeUndefined()
  for (const odd of [null, undefined, "salary.xlsx", { stack: page.script }]) {
    expect(DefectToFault(odd, page)).toBeUndefined()
  }
  const trap = Object.defineProperty(new Error("a"), "stack", {
    get: () => {
      throw new Error("no")
    }
  })
  expect(DefectToFault(trap, page)).toBeUndefined()
})
