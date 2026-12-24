import { expect, it } from "@effect/vitest"

import { HostName } from "@/shared/config/host.config"

import { DataDirectoryOf, FormerDirectoryOf } from "./data.config"

const { POSIX, WINDOWS } = HostName

it("keeps the data in the same place on every system", () => {
  expect(DataDirectoryOf("/Users/ann")).toBe("/Users/ann/.config/find3r")
  expect(DataDirectoryOf(String.raw`C:\Users\ann`)).toBe(String.raw`C:\Users\ann\.config\find3r`)
})

it("knows where older versions kept it", () => {
  expect(FormerDirectoryOf(POSIX, "/Users/ann", undefined)).toBe("/Users/ann/Library/Application Support/Find3r")
  expect(FormerDirectoryOf(WINDOWS, String.raw`C:\Users\ann`, String.raw`D:\Local`)).toBe(String.raw`D:\Local\Find3r`)
  // macOS has no such variable, and a stray one means nothing.
  expect(FormerDirectoryOf(POSIX, "/Users/ann", "/tmp")).toBe("/Users/ann/Library/Application Support/Find3r")
})

it("finds that folder without the variable, or when it names no absolute folder", () => {
  const home = String.raw`C:\Users\ann`
  for (const local of [undefined, "", "Local", "C:Local", "/tmp", String.raw`\\?\C:\Local`]) {
    expect(FormerDirectoryOf(WINDOWS, home, local), local).toBe(String.raw`C:\Users\ann\AppData\Local\Find3r`)
  }
})
