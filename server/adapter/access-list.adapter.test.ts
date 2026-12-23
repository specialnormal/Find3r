import { expect, it } from "@effect/vitest"

import { HostName } from "@/shared/config/host.config"

import { AccessListOf, IsClosedList, IsTrustedOwner, LongPath, RepairText } from "./access-list.adapter"
import { PrivacyKind } from "./privacy.adapter"

const user = "S-1-5-21-1111111111-2222222222-3333333333-1001"
/** Windows writes some accounts in short. On a build machine the user is `LA`, the built-in administrator. */
const own = [user, "LA"]

it("lets the user and the system alone in, and passes that on from a folder", () => {
  expect(AccessListOf(PrivacyKind.FILE, user)).toBe(`D:P(A;;FA;;;${user})(A;;FA;;;SY)`)
  expect(AccessListOf(PrivacyKind.FOLDER, user)).toBe(`D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`)
})

it("takes a list for closed when nobody else is in it", () => {
  for (const list of [
    // As Windows 11 and Server 2025 write what was set, what a child inherits, and rights as a number.
    "O:BAD:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)",
    "O:BAD:PAI(A;;FA;;;LA)(A;;FA;;;SY)",
    `O:${user}G:DUD:PAI(A;;0x1f01ff;;;${user})(A;;FA;;;S-1-5-18)`,
    `O:LAD:P(A;;FA;;;${user})`
  ]) {
    expect(IsClosedList(list, own, true), list).toBe(true)
  }
  for (const kind of Object.values(PrivacyKind)) {
    expect(IsClosedList(`O:${user}${AccessListOf(kind, user)}`, own, false)).toBe(true)
  }
})

it("trusts no owner but the user, the system and, for one of them, the administrators", () => {
  // An owner may always change the list, whatever is in it.
  const list = `D:P(A;;FA;;;${user})(A;;FA;;;SY)`
  for (const owner of [...own, "SY", "S-1-5-18"]) {
    expect(IsTrustedOwner(`O:${owner}${list}`, own, false), owner).toBe(true)
    expect(IsClosedList(`O:${owner}${list}`, own, false), owner).toBe(true)
  }
  for (const owner of ["BA", "S-1-5-32-544"]) {
    for (const isAdministrator of [true, false]) {
      expect(IsTrustedOwner(`O:${owner}${list}`, own, isAdministrator), owner).toBe(isAdministrator)
      expect(IsClosedList(`O:${owner}${list}`, own, isAdministrator), owner).toBe(isAdministrator)
    }
  }
  for (const text of [`O:BU${list}`, `O:DAD:P(A;;FA;;;LA)`, `O:${user}2${list}`, `G:LA${list}`, list, ""]) {
    expect(IsTrustedOwner(text, own, true), text).toBe(false)
    expect(IsClosedList(text, own, true), text).toBe(false)
  }
})

it("takes everything it is not sure about for open", () => {
  for (const list of [
    // Closed only as long as the folder above is.
    "O:BAD:(A;ID;FA;;;LA)(A;ID;FA;;;SY)",
    "O:BAD:AI(A;;FA;;;LA)(A;;FA;;;SY)",
    // The usual folder of a user, where administrators may read.
    "O:BAD:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)",
    `D:P(A;;FA;;;${user})(A;;FR;;;WD)`,
    `D:P(A;;FA;;;${user})(A;;FA;;;SY)(A;;FA;;;S-1-5-21-1111111111-2222222222-3333333333-1002)`,
    // No list at all lets everybody in, and an empty one nobody, the user included.
    "O:BAD:NO_ACCESS_CONTROL",
    "O:BA",
    "D:P",
    "",
    "D:P(A;;FA;;;SY)",
    // The user may only read, is shut out, or gets a right that counts for children alone.
    `D:P(A;;FR;;;${user})(A;;FA;;;SY)`,
    `D:P(D;;FA;;;${user})(A;;FA;;;SY)`,
    `D:P(A;OICIIO;FA;;;${user})(A;;FA;;;SY)`,
    `D:P(A;;FA;;;${user})(XA;;FR;;;WD;(@User.a==1))`,
    `D:P(A;;FA;;;${user})(OA;;FR;00000000-0000-0000-0000-000000000000;;WD)`,
    `D:P(A;;FA;;;${user}) and more`
  ]) {
    const owned = list.startsWith("D:") ? `O:LA${list}` : list
    expect(IsClosedList(owned, own, true), owned).toBe(false)
  }
})

it("writes long paths so that Windows does not cut or refuse them", () => {
  const deep = "a".repeat(250)
  expect(LongPath("C:\\Users\\me")).toBe("C:\\Users\\me")
  expect(LongPath(`C:\\${deep}`)).toBe(`\\\\?\\C:\\${deep}`)
  expect(LongPath(`\\\\nas\\photo\\${deep}`)).toBe(`\\\\?\\UNC\\nas\\photo\\${deep}`)
})

it("tells an administrator how to close a file of somebody else", () => {
  expect(RepairText(HostName.POSIX, "/it's here/master.key", "501")).toBe(
    String.raw`chown 501 '/it'\''s here/master.key' && chmod 600 '/it'\''s here/master.key'`
  )
  expect(RepairText(HostName.WINDOWS, "C:\\it's here\\master.key", user)).toBe(
    String.raw`takeown /F "C:\it's here\master.key" && icacls "C:\it's here\master.key" /reset && icacls "C:\it's here\master.key" /inheritance:r /grant:r "*${user}:F" "*S-1-5-18:F" && icacls "C:\it's here\master.key" /setowner "*${user}"`
  )
})
