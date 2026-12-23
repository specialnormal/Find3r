import { dlopen } from "bun:ffi"
import fs from "node:fs/promises"

import { AccessListOf, IsClosedList, LongPath } from "./access-list.adapter"
import { PrivacyCode, PrivacyKind } from "./privacy.adapter"

/**
 * Access lists through `advapi32`, for what neither Bun nor Node offers. Every call and its types were measured on
 * Windows Server 2025 with Bun 1.5.0, and `Get-Acl` saw the same lists. Handles and addresses are numbers of 64 bits.
 */

const Access = { GENERIC_WRITE: 0x4000_0000 } as const
const Information = { OWNER: 1, DACL: 4, PROTECTED: 0x8000_0000 } as const
const Token = { QUERY: 8, USER: 1 } as const
const Revision = 1
const FileObject = 1
const CreateNew = 1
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
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" }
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
  const room = Buffer.alloc(256)
  const answered = advapi.GetTokenInformation(token, Token.USER, room, room.length, Buffer.alloc(4))
  kernel.CloseHandle(token)
  must(answered)
  // The first field points at the account's number, which lies further on in the same room.
  const user = take(address((out) => must(advapi.ConvertSidToStringSidW(room.readBigUInt64LE(), out))))
  /** Both ways in which Windows writes this user. */
  const name = [user, using(parse(`O:${user}`), (security) => print(security, Information.OWNER)).slice("O:".length)]

  /** SECURITY_ATTRIBUTES */
  const attribute = (security: bigint) => {
    const data = Buffer.alloc(24)
    data.writeUInt32LE(data.length)
    data.writeBigUInt64LE(security, 8)
    return data
  }
  return {
    user,
    isClosed: (path: string) => {
      const security = address((out) =>
        zero(
          advapi.GetNamedSecurityInfoW(wide(LongPath(path)), FileObject, Information.DACL, null, null, null, null, out)
        )
      )
      return IsClosedList(
        using(security, (at) => print(at, Information.DACL)),
        name
      )
    },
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
      using(parse(AccessListOf(kind, user)), (security) => {
        const list = address((out) =>
          must(advapi.GetSecurityDescriptorDacl(security, Buffer.alloc(4), out, Buffer.alloc(4)))
        )
        const what = (Information.DACL | Information.PROTECTED) >>> 0
        zero(advapi.SetNamedSecurityInfoW(wide(LongPath(path)), FileObject, what, 0, 0, list, 0))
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
