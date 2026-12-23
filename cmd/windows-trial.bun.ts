/**
 * TRIAL, deleted after it: asks a real Windows what the port rests on. It is a plain script without Effect, because no
 * part of the app uses it. `cmd/windows-trial-run.bun.ts` plays it with Bun and as a compiled program.
 *
 *   bun cmd/windows-trial.bun.ts <new folder>
 *
 * Prints one line `PASS|FAIL <name>: <detail>` for each question, and leaves the folder for `Get-Acl` to look at.
 */
import { Database } from "bun:sqlite"
import fs, { constants } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"

const windows = process.platform === "win32"

const codeOf = (error: unknown) => {
  if (!(error instanceof Error)) return String(error)
  return "code" in error && typeof error.code === "string" ? error.code : `${error.name}: ${error.message}`
}
/** What a step gives: `ok`, or its error code. */
const outcome = (work: () => Promise<unknown>) =>
  work().then(
    () => "ok",
    (error: unknown) => codeOf(error)
  )
const say = (ok: boolean, name: string, detail: string) =>
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail.replaceAll(/\s*\r?\n\s*/g, " | ")}`)
const check = async (name: string, work: () => Promise<readonly [ok: boolean, detail: string]>) => {
  try {
    const [ok, detail] = await work()
    say(ok, name, detail)
  } catch (error) {
    say(false, name, `threw ${codeOf(error)}${error instanceof Error ? ` (${error.message})` : ""}`)
  }
}

// ---- P5a: Credential Manager ----

const secret = async () => {
  const item = { service: `find3r-trial-${crypto.randomUUID()}`, name: `item-${crypto.randomUUID()}` }
  const value = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")
  try {
    await check("P5a-secret-absent", async () => {
      const found = await Bun.secrets.get(item)
      return [found === null, `get of an unknown item gives ${found === null ? "null" : "something"}`]
    })
    await check("P5a-secret-set-get", async () => {
      const start = performance.now()
      await Bun.secrets.set({ ...item, value, persist: "local" })
      const found = await Bun.secrets.get(item)
      return [found === value, `read back ${found === value ? "equal" : "different"} in ${ms(start)}`]
    })
    if (windows) {
      await check("P5a-secret-persist", async () => {
        // Its output names every credential of this user, so only the lines about this one are kept.
        const text = await Bun.$`cmdkey /list`.quiet().text()
        const block = text.split(/(?=Target:)/).filter((one) => one.includes(item.service))
        const seen = block.join(" ").replaceAll(/\s+/g, " ").trim()
        return [/local machine/i.test(seen), `cmdkey says: ${seen || "nothing about the item"}`]
      })
    }
    await check("P5a-secret-replace", async () => {
      await Bun.secrets.set({ ...item, value: "other", persist: "local" })
      return [(await Bun.secrets.get(item)) === "other", "a second set replaces the value without asking"]
    })
  } finally {
    await check("P5a-secret-delete", async () => {
      const [first, second] = [await Bun.secrets.delete(item), await Bun.secrets.delete(item)]
      const left = await Bun.secrets.get(item)
      return [first && !second && left === null, `delete gives ${first}, then ${second}; get gives ${left}`]
    })
  }
}
const ms = (start: number) => `${Math.round(performance.now() - start)} ms`

// ---- P5b: access lists through bun:ffi ----

const Access = {
  READ_CONTROL_AND_WRITE_DAC: 0x0006_0000,
  GENERIC_READ: 0x8000_0000,
  GENERIC_WRITE: 0x4000_0000
} as const
const Information = { OWNER: 1, DACL: 4, PROTECTED: 0x8000_0000 } as const
const Create = { NEW: 1, OPEN: 3 } as const
const BackupSemantics = 0x0200_0000
const FileObject = 1
const System = "S-1-5-18"
const invalidHandle = 0xffff_ffff_ffff_ffffn

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le")

const openLibrary = async () => {
  const { dlopen } = await import("bun:ffi")
  const advapi = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["u64", "ptr"], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: ["u64", "u32", "u32", "ptr", "ptr"],
      returns: "i32"
    },
    GetSecurityDescriptorDacl: { args: ["u64", "ptr", "ptr", "ptr"], returns: "i32" },
    SetNamedSecurityInfoW: { args: ["ptr", "i32", "u32", "u64", "u64", "u64", "u64"], returns: "u32" },
    GetNamedSecurityInfoW: { args: ["ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    SetSecurityInfo: { args: ["u64", "i32", "u32", "u64", "u64", "u64", "u64"], returns: "u32" }
  }).symbols
  const kernel = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: "u64" },
    GetLastError: { args: [], returns: "u32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["u64"], returns: "u64" },
    lstrlenW: { args: ["u64"], returns: "i32" },
    RtlMoveMemory: { args: ["ptr", "u64", "u64"], returns: "void" },
    CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    FlushFileBuffers: { args: ["u64"], returns: "i32" },
    GetDiskFreeSpaceExW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" }
  }).symbols

  /** Keeps the code of a call that only says yes or no. */
  const must = (what: string, given: number) => {
    if (given === 0) throw new Error(`${what} failed with ${kernel.GetLastError()}`)
  }
  const zero = (what: string, code: number) => {
    if (code !== 0) throw new Error(`${what} gave ${code}`)
  }
  /** Calls with room for one address, and gives the address. */
  const address = (call: (out: Buffer) => void) => {
    const out = Buffer.alloc(8)
    call(out)
    return out.readBigUInt64LE()
  }
  /** Copies a text Windows has allocated, and frees it. */
  const take = (at: bigint) => {
    const text = Buffer.alloc(kernel.lstrlenW(at) * 2)
    if (text.length > 0) kernel.RtlMoveMemory(text, at, text.length)
    kernel.LocalFree(at)
    return text.toString("utf16le")
  }
  const sidText = (sid: bigint) =>
    take(address((out) => must("ConvertSidToStringSid", advapi.ConvertSidToStringSidW(sid, out))))

  const userSid = () => {
    const query = 8
    const tokenUser = 1
    const token = address((out) =>
      must("OpenProcessToken", advapi.OpenProcessToken(kernel.GetCurrentProcess(), query, out))
    )
    const room = Buffer.alloc(256)
    must("GetTokenInformation", advapi.GetTokenInformation(token, tokenUser, room, room.length, Buffer.alloc(4)))
    kernel.CloseHandle(token)
    return sidText(room.readBigUInt64LE())
  }
  /** SDDL writes well-known names, such as `SY`, in short. */
  const fullSid = (name: string) => {
    if (name.startsWith("S-")) return name
    const sid = address((out) => must("ConvertStringSidToSid", advapi.ConvertStringSidToSidW(wide(name), out)))
    const text = sidText(sid)
    kernel.LocalFree(sid)
    return text
  }
  const descriptor = (sddl: string) =>
    address((out) =>
      must("reading SDDL", advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), 1, out, null))
    )
  /** SECURITY_ATTRIBUTES */
  const attribute = (security: bigint) => {
    const data = Buffer.alloc(24)
    data.writeUInt32LE(data.length)
    data.writeBigUInt64LE(security, 8)
    return data
  }
  const listOf = (security: bigint) =>
    address((out) =>
      must(
        "GetSecurityDescriptorDacl",
        advapi.GetSecurityDescriptorDacl(security, Buffer.alloc(4), out, Buffer.alloc(4))
      )
    )
  const closed = (Information.DACL | Information.PROTECTED) >>> 0

  const createFile = (path: string, sddl: string | undefined, access: number, disposition: number, share = 7) => {
    const security = sddl === undefined ? undefined : descriptor(sddl)
    const handle = kernel.CreateFileW(
      wide(path),
      access,
      share,
      security === undefined ? null : attribute(security),
      disposition,
      BackupSemantics,
      0
    )
    const code = kernel.GetLastError()
    if (security !== undefined) kernel.LocalFree(security)
    if (handle === invalidHandle) throw new Error(`CreateFile failed with ${code}`)
    return handle
  }
  return {
    userSid,
    fullSid,
    createFile,
    close: (handle: bigint) => kernel.CloseHandle(handle),
    flush: (handle: bigint) => (kernel.FlushFileBuffers(handle) === 0 ? `error ${kernel.GetLastError()}` : "ok"),
    createFolder: (path: string, sddl: string) => {
      const security = descriptor(sddl)
      const made = kernel.CreateDirectoryW(wide(path), attribute(security))
      const code = kernel.GetLastError()
      kernel.LocalFree(security)
      if (made === 0) throw new Error(`CreateDirectory failed with ${code}`)
    },
    /** What `GetLastError` says after a call that must fail with 183. The runtime may run code of its own between. */
    lastError: (existing: string) => {
      const made = kernel.CreateDirectoryW(wide(existing), null)
      return [made, kernel.GetLastError()] as const
    },
    setByPath: (path: string, sddl: string) => {
      const security = descriptor(sddl)
      const code = advapi.SetNamedSecurityInfoW(wide(path), FileObject, closed, 0, 0, listOf(security), 0)
      kernel.LocalFree(security)
      zero("SetNamedSecurityInfo", code)
    },
    setByHandle: (handle: bigint, sddl: string) => {
      const security = descriptor(sddl)
      const code = advapi.SetSecurityInfo(handle, FileObject, closed, 0, 0, listOf(security), 0)
      kernel.LocalFree(security)
      zero("SetSecurityInfo", code)
    },
    readSddl: (path: string) => {
      const wanted = Information.OWNER | Information.DACL
      const security = address((out) =>
        zero(
          "GetNamedSecurityInfo",
          advapi.GetNamedSecurityInfoW(wide(path), FileObject, wanted, null, null, null, null, out)
        )
      )
      const text = take(
        address((out) =>
          must(
            "writing SDDL",
            advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW(security, 1, wanted, out, null)
          )
        )
      )
      kernel.LocalFree(security)
      return text
    },
    freeByte: (path: string) => {
      const out = Buffer.alloc(8)
      must("GetDiskFreeSpaceEx", kernel.GetDiskFreeSpaceExW(wide(path), out, null, null))
      return Number(out.readBigUInt64LE())
    }
  }
}
type Library = Awaited<ReturnType<typeof openLibrary>>

/** Only this user and the system may do anything, and nothing from above can change that. */
const judge = (library: Library, sddl: string, sid: string) => {
  const list = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl)
  const rule = [...(list?.[2] ?? "").matchAll(/\(([^)]*)\)/g)].map((one) => (one[1] ?? "").split(";"))
  const who = rule.map((part) => library.fullSid(part[5] ?? ""))
  const full = rule.every((part) => part[0] === "A" && (part[2] === "FA" || part[2] === "0x1f01ff"))
  return {
    guarded: list?.[1]?.includes("P") ?? false,
    alone: full && who.includes(sid) && who.every((one) => one === sid || one === System)
  }
}

const access = async (folder: string) => {
  const library = await openLibrary()
  const sid = library.userSid()
  const forFolder = `D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)`
  const forFile = `D:P(A;;FA;;;${sid})(A;;FA;;;SY)`
  const at = (name: string) => join(folder, name)
  const seen: Array<{ path: string; expect: "closed" | "inherited" | "open" }> = []
  const look = (name: string, path: string, expect: "closed" | "inherited" | "open") =>
    check(`P5b-${name}`, async () => {
      seen.push({ path, expect })
      const sddl = library.readSddl(path)
      const { alone, guarded } = judge(library, sddl, sid)
      const ok = expect === "open" ? !alone : alone && guarded === (expect === "closed")
      return [ok, `${sddl.replaceAll(sid, "<user>")} (only user and system: ${alone}, protected: ${guarded})`]
    })
  const act = async (name: string, work: () => Promise<unknown> | void) => {
    try {
      await work()
    } catch (error) {
      say(false, `P5b-${name}-do`, codeOf(error))
    }
  }

  await act("control", () => fs.mkdir(at("control")))
  await look("control-default-folder-is-open", at("control"), "open")

  await act("folder-create", () => library.createFolder(at("made"), forFolder))
  await look("folder-create", at("made"), "closed")
  await act("child", async () => {
    await fs.writeFile(join(at("made"), "child.txt"), "x")
    await fs.mkdir(join(at("made"), "sub", "deep"), { recursive: true })
    await fs.writeFile(join(at("made"), "sub", "deep", "ลูก.txt"), "x")
  })
  await look("child-file-inherits", join(at("made"), "child.txt"), "inherited")
  await look("child-folder-inherits", join(at("made"), "sub"), "inherited")
  await look("deep-file-inherits", join(at("made"), "sub", "deep", "ลูก.txt"), "inherited")

  await act("folder-set", async () => {
    await fs.mkdir(at("set"))
    library.setByPath(at("set"), forFolder)
    await fs.writeFile(join(at("set"), "child.txt"), "x")
  })
  await look("folder-set-by-path", at("set"), "closed")
  await look("folder-set-child-inherits", join(at("set"), "child.txt"), "inherited")

  await act("file-create", async () => {
    library.close(library.createFile(at("made.txt"), forFile, Access.GENERIC_WRITE, Create.NEW))
    // As the app would: closed while still empty, then filled through an ordinary handle.
    const handle = await fs.open(at("made.txt"), "r+")
    await handle.writeFile("filled later")
    await handle.sync()
    await handle.close()
  })
  await look("file-create", at("made.txt"), "closed")
  await act("file-set", async () => {
    await (await fs.open(at("set.txt"), "wx")).close()
    library.setByPath(at("set.txt"), forFile)
  })
  await look("file-set-by-path", at("set.txt"), "closed")
  await act("file-handle", async () => {
    await (await fs.open(at("handle.txt"), "wx")).close()
    const handle = library.createFile(at("handle.txt"), undefined, Access.READ_CONTROL_AND_WRITE_DAC, Create.OPEN)
    library.setByHandle(handle, forFile)
    library.close(handle)
  })
  await look("file-set-by-handle", at("handle.txt"), "closed")
  await act("rename", async () => {
    await (await fs.open(at("before.txt"), "wx")).close()
    library.setByPath(at("before.txt"), forFile)
    await fs.writeFile(at("after.txt"), "older, open to others")
    await fs.rename(at("before.txt"), at("after.txt"))
  })
  await look("rename-over-keeps-list", at("after.txt"), "closed")
  await act("chmod", async () => {
    await fs.chmod(at("set.txt"), 0o400)
    await fs.chmod(at("set.txt"), 0o600)
  })
  await look("chmod-keeps-list", at("set.txt"), "closed")

  await check("P5b-info-create-twice", async () => {
    const again = await outcome(async () =>
      library.createFile(at("made.txt"), forFile, Access.GENERIC_WRITE, Create.NEW)
    )
    return [again.includes(" 80"), `CREATE_NEW over an existing file: ${again}`]
  })
  await check("P5b-info-last-error", async () => {
    const code = Array.from({ length: 200 }, () => library.lastError(at("made")))
    const good = code.filter(([made, last]) => made === 0 && last === 183).length
    return [good === 200, `GetLastError was right after ${good} of 200 failed calls`]
  })
  await check("P5b-info-folder-flush", async () => {
    const handle = library.createFile(at("made"), undefined, Access.GENERIC_WRITE, Create.OPEN)
    const flushed = library.flush(handle)
    library.close(handle)
    return [flushed === "ok", `FlushFileBuffers on a folder opened for writing: ${flushed}`]
  })
  await check("P5d-rename-over-foreign-open", async () => {
    const result: string[] = []
    for (const [name, share] of [
      ["no sharing", 0],
      ["read sharing", 1],
      ["read, write and delete sharing", 7]
    ] as const) {
      await fs.writeFile(at("held.txt"), "old")
      await fs.writeFile(at("new.txt"), "new")
      const handle = library.createFile(at("held.txt"), undefined, Access.GENERIC_READ, Create.OPEN, share)
      result.push(`${name}: ${await outcome(() => fs.rename(at("new.txt"), at("held.txt")))}`)
      library.close(handle)
    }
    return [true, `rename over a file another program holds with ${result.join("; ")}`]
  })
  await check("P5d-free-space", async () => {
    const { bavail, bsize } = await fs.statfs(folder)
    const [node, system] = [bavail * bsize, library.freeByte(folder)]
    return [Math.abs(node - system) < 256 * 2 ** 20, `statfs ${node}, GetDiskFreeSpaceEx ${system}`]
  })
  // For the check by PowerShell, which shares no code with this one.
  await fs.writeFile(at("access.json"), JSON.stringify({ sid, seen }))
}

// ---- P5c: where a file came from ----

const zone = async (folder: string) => {
  const path = join(folder, "zone รายงาน.txt")
  const stream = `${path}:Zone.Identifier`
  const text = "[ZoneTransfer]\r\nZoneId=3"
  const past = new Date("2020-02-03T04:05:06.789Z")
  await check("P5c-zone", async () => {
    await fs.writeFile(path, "content")
    await fs.utimes(path, past, past)
    const before = await fs.stat(path)
    await fs.writeFile(stream, text)
    const after = await fs.stat(path)
    const [back, content] = [await fs.readFile(stream, "utf8"), await fs.readFile(path, "utf8")]
    const time = after.mtimeMs === before.mtimeMs ? "is unchanged" : `moved to ${after.mtime.toISOString()}`
    const kept = content === "content" && after.size === before.size
    return [back === text && kept, `read back ${back === text}, content and size kept ${kept}, mtime ${time}`]
  })
  await check("P5c-zone-then-time", async () => {
    await fs.utimes(path, past, past)
    const [time, back] = [(await fs.stat(path)).mtimeMs, await fs.readFile(stream, "utf8")]
    return [time === past.getTime() && back === text, `time set afterwards: ${time === past.getTime()}, mark kept`]
  })
  await check("P5c-zone-after-rename", async () => {
    await fs.rename(path, `${path}.moved`)
    const back = await outcome(() => fs.readFile(`${path}.moved:Zone.Identifier`))
    const name = (await fs.readdir(folder)).filter((one) => one.startsWith("zone"))
    await fs.rename(`${path}.moved`, path)
    return [back === "ok" && name.length === 1, `mark after a rename: ${back}; readdir shows ${name.length} name`]
  })
}

// ---- P5d: the file system through Bun ----

const disk = async (folder: string) => {
  const at = (...name: string[]) => join(folder, ...name)
  const file = async (name: string, text = "x") => {
    await fs.writeFile(at(name), text)
    return at(name)
  }
  const mode = async (path: string) => ((await fs.stat(path)).mode & 0o777).toString(8)

  await check("P5d-environment", async () => {
    const own = windows ? process.env["LOCALAPPDATA"] : homedir()
    const part = {
      LOCALAPPDATA: process.env["LOCALAPPDATA"],
      homedir: homedir(),
      tmpdir: tmpdir(),
      realTmpdir: await fs.realpath(tmpdir()).catch(codeOf),
      arch: process.arch,
      bun: Bun.version,
      uid: process.getuid?.(),
      zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
      argv0: process.argv0,
      execPath: process.execPath
    }
    return [own !== undefined && own !== "", JSON.stringify(part)]
  })
  await check("P5d-chmod", async () => {
    const path = await file("mode.txt")
    const first = await mode(path)
    await fs.chmod(path, 0o600)
    const priv = await mode(path)
    await fs.mkdir(at("mode"), { mode: 0o700 })
    return [true, `new file ${first}, after chmod 600 ${priv}, folder made with 700 ${await mode(at("mode"))}`]
  })
  await check("P5d-read-only", async () => {
    const path = await file("locked.txt")
    await fs.chmod(path, 0o400)
    const locked = await mode(path)
    const write = await outcome(() => fs.writeFile(path, "y"))
    const rename = await outcome(() => fs.rename(path, `${path}.2`))
    if (rename === "ok") await fs.rename(`${path}.2`, path)
    const over = await outcome(async () => fs.rename(await file("over.txt"), path))
    if (over === "ok") await fs.chmod(path, 0o400)
    const unlink = await outcome(() => fs.unlink(path))
    if (unlink === "ok") await fs.chmod(await file("locked.txt"), 0o400)
    const remove = await outcome(() => fs.rm(path, { force: true }))
    if (remove === "ok") await fs.chmod(await file("locked.txt"), 0o400)
    await fs.chmod(path, 0o600)
    const cleared = await outcome(() => fs.unlink(path))
    const detail = { mode: locked, write, rename, renameOver: over, unlink, rm: remove, unlinkAfterChmod600: cleared }
    return [cleared === "ok", JSON.stringify(detail)]
  })
  await check("P5d-folder-rename", async () => {
    for (const name of ["from", "empty", "full"]) await fs.mkdir(at(name))
    await file(join("from", "a.txt"))
    await file(join("full", "b.txt"))
    const full = await outcome(() => fs.rename(at("from"), at("full")))
    const empty = await outcome(() => fs.rename(at("from"), at("empty")))
    if (empty === "ok") await fs.rename(at("empty"), at("from"))
    else await fs.rmdir(at("empty"))
    const absent = await outcome(() => fs.rename(at("from"), at("empty")))
    return [absent === "ok", `onto a full folder ${full}, an empty one ${empty}, none ${absent}`]
  })
  await check("P5d-folder-sync", async () => {
    const result: string[] = []
    for (const flag of ["r", "r+"]) {
      const opened = await outcome(async () => {
        const handle = await fs.open(folder, flag)
        result.push(`sync after "${flag}": ${await outcome(() => handle.sync())}`)
        await handle.close()
      })
      result.push(`open "${flag}": ${opened}`)
    }
    return [true, result.join(", ")]
  })
  await check("P5d-file-sync", async () => {
    const path = await file("sync.txt")
    const [write, read] = [await fs.open(path, "r+"), await fs.open(path, "r")]
    const result = [await outcome(() => write.sync()), await outcome(() => read.sync())]
    await write.close()
    await read.close()
    return [result[0] === "ok", `file opened for writing ${result[0]}, for reading ${result[1]}`]
  })
  await check("P5d-open-file", async () => {
    const path = await file("open.txt", "old")
    const reader = await fs.open(path, "r")
    const over = await outcome(async () => fs.rename(await file("next.txt", "new"), path))
    const old = await reader.readFile("utf8")
    const away = await outcome(() => fs.rename(path, at("away.txt")))
    if (away === "ok") await fs.rename(at("away.txt"), path)
    const unlink = await outcome(() => fs.unlink(path))
    const again = await outcome(() => file("open.txt"))
    await reader.close()
    const detail = { renameOver: over, readerSees: old, renameAway: away, unlink, makeAgain: again }
    return [true, `our own reader is open: ${JSON.stringify(detail)}`]
  })
  await check("P5d-link", async () => {
    const path = await file("link.txt")
    const made = await outcome(() => fs.link(path, at("linked.txt")))
    const twice = await outcome(() => fs.link(path, at("linked.txt")))
    const exclusive = await outcome(async () => (await fs.open(path, "wx")).close())
    return [made === "ok" && twice === "EEXIST", `hard link ${made}, over a file ${twice}, open "wx" ${exclusive}`]
  })
  await check("P5d-no-follow", async () => {
    const flag: Readonly<Record<string, number | undefined>> = constants
    const path = await file("aim.txt")
    const symlink = await outcome(() => fs.symlink(path, at("symlink.txt")))
    await fs.mkdir(at("aim"))
    const junction = await outcome(() => fs.symlink(at("aim"), at("junction"), "junction"))
    const seen = junction === "ok" ? (await fs.lstat(at("junction"))).isSymbolicLink() : undefined
    const detail = {
      O_NOFOLLOW: flag["O_NOFOLLOW"] ?? "undefined",
      O_NONBLOCK: flag["O_NONBLOCK"] ?? "undefined",
      symlink,
      openSymlink:
        symlink === "ok"
          ? await outcome(async () =>
              (await fs.open(at("symlink.txt"), constants.O_RDONLY | constants.O_NOFOLLOW)).close()
            )
          : "not run",
      junction,
      lstatSeesJunction: seen
    }
    return [true, JSON.stringify(detail)]
  })
  await check("P5d-long-path", async () => {
    const deep = at(...Array.from({ length: 6 }, (_, index) => `${index}`.repeat(50)))
    await fs.mkdir(deep, { recursive: true })
    const path = join(deep, "ไฟล์.txt")
    await fs.writeFile(path, "long")
    await fs.rename(path, `${path}.moved`)
    const text = await fs.readFile(`${path}.moved`, "utf8")
    const [name] = await fs.readdir(deep)
    const real = await outcome(() => fs.realpath(deep))
    await fs.rm(at("0".repeat(50)), { recursive: true })
    const good = text === "long" && name === "ไฟล์.txt.moved"
    return [good, `${path.length} characters: write, rename, read and list ${good}, realpath ${real}`]
  })
  await check("P5d-thai-name", async () => {
    const list = ["รายงานการประชุม น้ำใจ.txt", "Cafe\u0301.txt", "Café.txt"]
    await fs.mkdir(at("name"))
    for (const name of list) await file(join("name", name))
    const seen = await fs.readdir(at("name"))
    return [list.every((name) => seen.includes(name)), `${seen.length} of ${list.length} names come back unchanged`]
  })
  await check("P5d-refused-name", async () => {
    const result: string[] = []
    for (const [index, name] of [
      "a:b",
      "a?b",
      "CON",
      "con.txt",
      "NUL",
      "dot.",
      "space ",
      "a|b",
      "back\\slash"
    ].entries()) {
      const own = `refused-${index}`
      await fs.mkdir(at(own))
      const made = await outcome(() => file(join(own, name)))
      result.push(`${JSON.stringify(name)} ${made} -> ${JSON.stringify(await fs.readdir(at(own)))}`)
    }
    return [true, result.join("; ")]
  })
  await check("P5d-case", async () => {
    await file("Case.txt")
    const found = await outcome(() => fs.stat(at("CASE.TXT")))
    return [true, `another case finds the file: ${found}; realpath gives ${await real(at("CASE.TXT"), folder)}`]
  })
  await check("P5d-time", async () => {
    const path = await file("time.txt")
    const time = new Date("2024-05-06T07:08:09.123Z")
    await fs.utimes(path, time, time)
    const seen = (await fs.stat(path)).mtimeMs
    return [seen === time.getTime(), `set ${time.getTime()}, read ${seen}`]
  })
  await check("P5d-lock", async () => {
    const [first, second] = [new Database(at("lock")), new Database(at("lock"))]
    first.run("BEGIN EXCLUSIVE")
    const other = await outcome(async () => {
      second.run("PRAGMA busy_timeout = 0")
      second.run("BEGIN EXCLUSIVE")
    })
    first.close()
    second.close()
    const removed = await outcome(() => fs.unlink(at("lock")))
    return [other.startsWith("SQLITE_BUSY"), `a second holder gets ${other}; unlink after close ${removed}`]
  })
}
const real = (path: string, folder: string) =>
  fs.realpath(path).then(
    (found) => found.slice(folder.length + 1) || found,
    (error: unknown) => codeOf(error)
  )

const folder = resolve(process.argv[2] ?? "")
if (process.argv[2] === undefined) throw new Error("Name a new folder.")
await fs.mkdir(folder, { recursive: true })
await secret()
if (windows) await check("P5b-library", async () => (await access(folder), [true, "every call was made"]))
await zone(folder)
await disk(folder)
