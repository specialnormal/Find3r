import { HostName } from "@/shared/config/host.config"

import { PrivacyKind } from "./privacy.adapter"

/** Access lists of Windows in their text form, SDDL. */

const AccessConfig = {
  /** The system's own account, by number and in short. */
  SYSTEM: "S-1-5-18",
  SYSTEM_SHORT: "SY",
  /** The group of administrators, by number and in short. It owns what one of them makes. */
  ADMINISTRATOR: "S-1-5-32-544",
  ADMINISTRATOR_SHORT: "BA",
  /** Every right to a file. Windows writes it as either. */
  FULL: ["FA", "0x1f01ff"],
  /** From here on `CreateDirectoryW` wants the long form. Files have 12 characters more. */
  LONG: 248
} as const

const everything: ReadonlySet<string> = new Set(AccessConfig.FULL)
const system: ReadonlySet<string> = new Set([AccessConfig.SYSTEM, AccessConfig.SYSTEM_SHORT])
export const AdministratorId = AccessConfig.ADMINISTRATOR
const administrator: ReadonlySet<string> = new Set([AccessConfig.ADMINISTRATOR, AccessConfig.ADMINISTRATOR_SHORT])

/**
 * Lets this user and the system do everything and nobody else anything. `P` keeps the folder above from adding to it,
 * and `OICI` passes it on to everything in the folder.
 */
export const AccessListOf = (kind: PrivacyKind, user: string): string => {
  const flag = kind === PrivacyKind.FOLDER ? "OICI" : ""
  return `D:P(A;${flag};FA;;;${user})(A;${flag};FA;;;${AccessConfig.SYSTEM_SHORT})`
}

/**
 * Whether the owner is the user, the system or, for one of them, the administrators. An owner may change the list at any
 * time, whatever is in it. `user` holds every way in which Windows writes that account.
 */
export const IsTrustedOwner = (sddl: string, user: ReadonlyArray<string>, isAdministrator: boolean): boolean => {
  const owner = /^O:([^:()]+?)(?:G:[^:()]+?)?D:/.exec(sddl)?.[1] ?? ""
  return user.includes(owner) || system.has(owner) || (isAdministrator && administrator.has(owner))
}

/**
 * Whether a list lets the user in and nobody else but the system, and stays that way: its owner is trusted, and the
 * folder above adds nothing to it. Anything unexpected counts as open, such as no list at all, which lets everybody in.
 */
export const IsClosedList = (sddl: string, user: ReadonlyArray<string>, isAdministrator: boolean): boolean => {
  const rule = /^O:[^:()]+?(?:G:[^:()]+?)?D:(?:AR|AI)*P(?:AR|AI)*((?:\([^()]*\))+)$/.exec(sddl)?.[1]
  if (rule === undefined || !IsTrustedOwner(sddl, user, isAdministrator)) return false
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
  // `takeown` gives it to whoever types this, which may be another account.
  const owner = `icacls ${quoted} /setowner "*${user}"`
  return `takeown /F ${quoted} && icacls ${quoted} /reset && icacls ${quoted} /inheritance:r ${grant} && ${owner}`
}
