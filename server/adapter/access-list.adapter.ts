import { HostName } from "@/shared/config/host.config"

import { PrivacyKind } from "./privacy.adapter"

/** Access lists of Windows in their text form, SDDL. */

const AccessConfig = {
  /** The system's own account, by number and in short. */
  SYSTEM: "S-1-5-18",
  SYSTEM_SHORT: "SY",
  /** Every right to a file. Windows writes it as either. */
  FULL: ["FA", "0x1f01ff"],
  /** From here on `CreateDirectoryW` wants the long form. Files have 12 characters more. */
  LONG: 248
} as const

const everything: ReadonlySet<string> = new Set(AccessConfig.FULL)
const system: ReadonlySet<string> = new Set([AccessConfig.SYSTEM, AccessConfig.SYSTEM_SHORT])

/**
 * Lets this user and the system do everything and nobody else anything. `P` keeps the folder above from adding to it,
 * and `OICI` passes it on to everything in the folder.
 */
export const AccessListOf = (kind: PrivacyKind, user: string): string => {
  const flag = kind === PrivacyKind.FOLDER ? "OICI" : ""
  return `D:P(A;${flag};FA;;;${user})(A;${flag};FA;;;${AccessConfig.SYSTEM_SHORT})`
}

/**
 * Whether a list lets the user in and nobody else but the system. `user` holds every way in which Windows writes that
 * account. Anything unexpected counts as open, such as no list at all, which lets everybody in.
 */
export const IsClosedList = (sddl: string, user: ReadonlyArray<string>): boolean => {
  const rule = /^(?:O:[^:()]+?)?(?:G:[^:()]+?)?D:(?:P|AR|AI)*((?:\([^()]*\))+)$/.exec(sddl)?.[1]
  if (rule === undefined) return false
  const entry = Array.from(rule.matchAll(/\(([^()]*)\)/g), ([, text = ""]) => text.split(";"))
  const isFull = ([type, , right = ""]: ReadonlyArray<string>) => type === "A" && everything.has(right)
  const isUser = ([, flag = "", , , , who = ""]: ReadonlyArray<string>) => user.includes(who) && !flag.includes("IO")
  return (
    entry.every(
      (one) => one.length === 6 && isFull(one) && (user.includes(one[5] ?? "") || system.has(one[5] ?? ""))
    ) && entry.some(isUser)
  )
}

/** Windows takes paths of 260 characters and more only in this form, which skips every other rule for names. */
export const LongPath = (path: string): string => {
  if (path.length < AccessConfig.LONG) return path
  return path.startsWith("\\\\") ? `\\\\?\\UNC\\${path.slice(2)}` : `\\\\?\\${path}`
}

/** The commands that give this file to the user alone, for a shell of that host. `user` is a number on both. */
export const RepairText = (host: HostName, path: string, user: string): string => {
  if (host === HostName.POSIX) {
    const quoted = `'${path.replaceAll("'", String.raw`'\''`)}'`
    return `chown ${user} ${quoted} && chmod 600 ${quoted}`
  }
  // No name on Windows holds a quote. Accounts go by number, because their names depend on the language.
  const quoted = `"${path}"`
  const grant = `/grant:r "*${user}:F" "*${AccessConfig.SYSTEM}:F"`
  return `takeown /F ${quoted} && icacls ${quoted} /reset && icacls ${quoted} /inheritance:r ${grant}`
}
