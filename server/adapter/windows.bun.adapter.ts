import { dlopen } from "bun:ffi"
import fs from "node:fs/promises"

import { AccessListOf, AdministratorId, IsClosedList, IsTrustedOwner, LongPath } from "./access-list.adapter"
import { FactOf, FactSize, MarkedAttribute, type LockMark } from "./lock-mark.adapter"
import { PrivacyCode, PrivacyKind } from "./privacy.adapter"

/**
 * Access lists and file handles, for what neither Bun nor Node offers. Every call and its types were measured on
 * Windows Server 2025 with Bun 1.5.0, and `Get-Acl` saw the same lists. Handles and addresses are numbers of 64 bits.
 */

const Access = { GENERIC_READ: 0x8000_0000, GENERIC_WRITE: 0x4000_0000, READ_MARK: 0x80, WRITE_MARK: 0x100 } as const
const Information = { OWNER: 1, DACL: 4, PROTECTED: 0x8000_0000 } as const
const Token = { QUERY: 8, USER: 1, GROUP: 2 } as const
/** To use a file while others have it open, and a link rather than what it leads to. */
const Share = { READ: 1, WRITE: 2, DELETE: 4 } as const
const OpenLink = 0x0020_0000
/** One read. Any key in text form is shorter. */
const PartSize = 4_096
/** FILE_BASIC_INFO: four times, of which zero changes none, and the attributes. */
const Basic = { CLASS: 0, SIZE: 40, ATTRIBUTE: 32 } as const
const Revision = 1
const FileObject = 1
const CreateNew = 1
const OpenExisting = 3
const InvalidHandle = 0xffff_ffff_ffff_ffffn

/** Windows's own numbers for what the other systems name. */
const codeOf = {
  2: PrivacyCode.ABSENT,
  3: PrivacyCode.ABSENT,
  5: PrivacyCode.DENIED,
  80: PrivacyCode.EXISTS,
  183: PrivacyCode.EXISTS
} as const
const isKnown = (code: number): code is keyof typeof codeOf => code in codeOf

const failure = (code: string) => Object.assign(new Error(code), { code })
const refuse = (code: number) => failure(isKnown(code) ? codeOf[code] : `WIN32_${code}`)

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le")

const open = () => {
  const advapi = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["u64", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: ["u64", "u32", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorDacl: { args: ["u64", "ptr", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorOwner: { args: ["u64", "ptr", "ptr"], returns: "i32" },
    GetSecurityInfo: { args: ["u64", "i32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    SetNamedSecurityInfoW: { args: ["ptr", "i32", "u32", "u64", "u64", "u64", "u64"], returns: "u32" },
    GetNamedSecurityInfoW: { args: ["ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" }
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
    GetFileInformationByHandle: { args: ["u64", "ptr"], returns: "i32" },
    SetFileInformationByHandle: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" }
  }).symbols

  /** For calls that say only yes or no, and keep the reason. */
  const must = (given: number) => {
    if (given === 0) throw refuse(kernel.GetLastError())
  }
  /** For calls that answer with the reason itself. */
  const zero = (code: number) => {
    if (code !== 0) throw refuse(code)
  }
  /** Calls with room for one address, and gives the address. */
  const address = (call: (out: Buffer) => void) => {
    const out = Buffer.alloc(8)
    call(out)
    return out.readBigUInt64LE()
  }
  /** Copies a text that Windows has allocated, and frees it. */
  const take = (at: bigint) => {
    const text = Buffer.alloc(kernel.lstrlenW(at) * 2)
    if (text.length > 0) kernel.RtlMoveMemory(text, at, text.length)
    kernel.LocalFree(at)
    return text.toString("utf16le")
  }
  /** Works with something that Windows has allocated, and frees it. */
  const using = <A>(at: bigint, work: (at: bigint) => A) => {
    try {
      return work(at)
    } finally {
      kernel.LocalFree(at)
    }
  }
  const parse = (sddl: string) =>
    address((out) => must(advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), Revision, out, null)))
  const print = (security: bigint, wanted: number) =>
    take(
      address((out) =>
        must(advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW(security, Revision, wanted, out, null))
      )
    )

  const token = address((out) => must(advapi.OpenProcessToken(kernel.GetCurrentProcess(), Token.QUERY, out)))
  const tokenOf = (kind: number) => {
    const size = Buffer.alloc(4)
    // Without room it only says how much it needs.
    advapi.GetTokenInformation(token, kind, null, 0, size)
    const room = Buffer.alloc(size.readUInt32LE())
    must(advapi.GetTokenInformation(token, kind, room, room.length, size))
    return room
  }
  /** The accounts of a list that starts there. Each entry points at a number further on in the same room. */
  const accountOf = (room: Buffer, start: number, count: number) =>
    Array.from({ length: count }, (_, index) =>
      take(address((out) => must(advapi.ConvertSidToStringSidW(room.readBigUInt64LE(start + index * 16), out))))
    )
  const [user = "", ...group] = (() => {
    try {
      const all = tokenOf(Token.GROUP)
      return [...accountOf(tokenOf(Token.USER), 0, 1), ...accountOf(all, 8, all.readUInt32LE())]
    } finally {
      kernel.CloseHandle(token)
    }
  })()
  // Windows names the group also when the program was started without its rights, and it owns the same files then.
  const isAdministrator = group.includes(AdministratorId)
  /** Both ways in which Windows writes this user. */
  const name = [user, using(parse(`O:${user}`), (security) => print(security, Information.OWNER)).slice("O:".length)]

  /** SECURITY_ATTRIBUTES */
  const attribute = (security: bigint) => {
    const data = Buffer.alloc(24)
    data.writeUInt32LE(data.length)
    data.writeBigUInt64LE(security, 8)
    return data
  }
  const wanted = Information.OWNER | Information.DACL
  /** The owner and the list, in text form. */
  const listOf = (path: string) =>
    using(
      address((out) =>
        zero(advapi.GetNamedSecurityInfoW(wide(LongPath(path)), FileObject, wanted, null, null, null, null, out))
      ),
      (at) => print(at, wanted)
    )
  /** Works with what has this name now, a link itself included, and says what it is. */
  const withFile = <A>(path: string, access: number, work: (handle: bigint, fact: ReturnType<typeof FactOf>) => A) => {
    const share = Share.READ | Share.WRITE | Share.DELETE
    const handle = kernel.CreateFileW(wide(LongPath(path)), access, share, null, OpenExisting, OpenLink, 0)
    if (handle === InvalidHandle) throw refuse(kernel.GetLastError())
    try {
      const data = Buffer.alloc(FactSize)
      must(kernel.GetFileInformationByHandle(handle, data))
      return work(handle, FactOf(data))
    } finally {
      kernel.CloseHandle(handle)
    }
  }
  /** Everything up to the end, so nothing behind a key stays unseen. */
  const contentOf = (handle: bigint) => {
    const part: Buffer[] = []
    for (;;) {
      const [room, count] = [Buffer.alloc(PartSize), Buffer.alloc(4)]
      must(kernel.ReadFile(handle, room, room.length, count, null))
      if (count.readUInt32LE() === 0) return Buffer.concat(part).toString("utf8")
      part.push(room.subarray(0, count.readUInt32LE()))
    }
  }
  const setMark = (handle: bigint, attribute: number, isLocked: boolean) => {
    const data = Buffer.alloc(Basic.SIZE)
    data.writeUInt32LE(MarkedAttribute(attribute, isLocked), Basic.ATTRIBUTE)
    must(kernel.SetFileInformationByHandle(handle, Basic.CLASS, data, data.length))
  }
  return {
    user,
    isClosed: (path: string) => IsClosedList(listOf(path), name, isAdministrator),
    /** Judges and reads through one handle, so nobody can exchange the file in between. */
    read: (path: string) =>
      withFile(path, Access.GENERIC_READ, (handle, { isFile }) => {
        if (!isFile) throw failure(PrivacyCode.LINK)
        const list = using(
          address((out) => zero(advapi.GetSecurityInfo(handle, FileObject, wanted, null, null, null, null, out))),
          (security) => print(security, wanted)
        )
        if (!IsClosedList(list, name, isAdministrator)) throw failure(PrivacyCode.OPEN)
        return contentOf(handle)
      }),
    takeMark: (path: string) =>
      withFile(path, Access.READ_MARK | Access.WRITE_MARK, (handle, { attribute, id, isFile, isLocked }) => {
        if (!isFile || !isLocked) return
        setMark(handle, attribute, false)
        return id
      }),
    restoreMark: (path: string, known: string) =>
      withFile(path, Access.READ_MARK | Access.WRITE_MARK, (handle, { attribute, id }) => {
        if (id === known) setMark(handle, attribute, true)
      }),
    create: (path: string, kind: PrivacyKind) =>
      using(parse(AccessListOf(kind, user)), (security) => {
        const [at, option] = [wide(LongPath(path)), attribute(security)]
        if (kind === PrivacyKind.FOLDER) return must(kernel.CreateDirectoryW(at, option))
        const handle = kernel.CreateFileW(at, Access.GENERIC_WRITE, 0, option, CreateNew, 0, 0)
        if (handle === InvalidHandle) throw refuse(kernel.GetLastError())
        kernel.CloseHandle(handle)
      }),
    /** What a folder holds already gets the same, apart from rights that it was given itself. */
    close: (path: string, kind: PrivacyKind) =>
      using(parse(`O:${user}${AccessListOf(kind, user)}`), (security) => {
        const list = address((out) =>
          must(advapi.GetSecurityDescriptorDacl(security, Buffer.alloc(4), out, Buffer.alloc(4)))
        )
        // Only when it must be, since not everybody who may change the list may also take the file.
        const isTrusted = IsTrustedOwner(listOf(path), name, isAdministrator)
        const owner = isTrusted
          ? 0
          : address((out) => must(advapi.GetSecurityDescriptorOwner(security, out, Buffer.alloc(4))))
        const what = (Information.DACL | Information.PROTECTED | (isTrusted ? 0 : Information.OWNER)) >>> 0
        zero(advapi.SetNamedSecurityInfoW(wide(LongPath(path)), FileObject, what, owner, 0, list, 0))
      })
  }
}
type Library = ReturnType<typeof open>

let library: Library | undefined
/** Opened on first use, because only Windows has it. */
const own = () => (library ??= open())

const verify = (path: string) => {
  if (!own().isClosed(path)) throw failure(PrivacyCode.OPEN)
}

/** Steps for `privacy.bun.adapter.ts`. Each throws an error with a `code`. */
export const WindowsAccess = {
  isClosed: async (path: string) => own().isClosed(path),
  read: async (path: string) => own().read(path),
  create: async (path: string, kind: PrivacyKind) => {
    own().create(path, kind)
    try {
      // A disk that knows no owners, such as exFAT, makes it all the same.
      verify(path)
    } catch (error) {
      await (kind === PrivacyKind.FOLDER ? fs.rmdir(path) : fs.unlink(path))
      throw error
    }
  },
  close: async (path: string, kind: PrivacyKind) => {
    // The mark "read-only" is no right, and an app may have set it.
    if (kind === PrivacyKind.FILE) await fs.chmod(path, 0o600)
    own().close(path, kind)
    verify(path)
  },
  user: () => own().user
} as const

/** For `durable.bun.adapter.ts`. */
export const WindowsMark: LockMark = {
  take: async (path) => own().takeMark(path),
  restore: async (path, id) => own().restoreMark(path, id)
}
