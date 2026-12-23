import { expect, it } from "@effect/vitest"

import { HostName } from "@/shared/config/host.config"

import { DataDirectoryOf } from "./data.config"

const { POSIX, WINDOWS } = HostName

it("keeps the data where each system wants it", () => {
  expect(DataDirectoryOf(POSIX, "/Users/ann", undefined)).toBe("/Users/ann/Library/Application Support/Find3r")
  // It never leaves this computer, unlike the roaming folder beside it.
  expect(DataDirectoryOf(WINDOWS, String.raw`C:\Users\ann`, String.raw`D:\Local`)).toBe(String.raw`D:\Local\Find3r`)
  // macOS has no such variable, and a stray one means nothing.
  expect(DataDirectoryOf(POSIX, "/Users/ann", "/tmp")).toBe("/Users/ann/Library/Application Support/Find3r")
})

it("finds the folder without the variable, or when it names no absolute folder", () => {
  const home = String.raw`C:\Users\ann`
  for (const local of [undefined, "", "Local", "C:Local", "/tmp", String.raw`\\?\C:\Local`]) {
    expect(DataDirectoryOf(WINDOWS, home, local), local).toBe(String.raw`C:\Users\ann\AppData\Local\Find3r`)
  }
})
