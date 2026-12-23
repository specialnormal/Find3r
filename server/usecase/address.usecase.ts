import type { Connection } from "../entity/connection.entity"

/** Where the credential is sent and how it is signed. Two equal ones lead to the same server. */
export type Address = Pick<Connection, "endpoint" | "region" | "addressing">

export const IsSameAddress = (left: Address, right: Address): boolean =>
  left.endpoint === right.endpoint && left.region === right.region && left.addressing === right.addressing

/** The eight 16-bit groups of an IPv6 host as `URL` writes it: bracketed, compressed and without dotted parts. */
const groupOf = (host: string): ReadonlyArray<number> | undefined => {
  const inner = /^\[(.+)\]$/.exec(host)?.[1]
  if (inner === undefined) return undefined
  const [head = [], tail = []] = inner
    .split("::")
    .map((half) => (half === "" ? [] : half.split(":").map((group) => Number.parseInt(group, 16))))
  return [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail]
}

const dotted = (high = 0, low = 0) => [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")

// Mapped, compatible and translated addresses, then both NAT64 prefixes. Their last 32 bits are IPv4.
const embedded = /^(?:0,0,0,0,0,(?:0|65535)|0,0,0,0,65535,0|100,65435,0,0,0,0|100,65435,1,\d+,\d+,\d+),\d+,\d+$/

/** The IPv4 address that packets for this IPv6 address may end up at. */
const inner = (group: ReadonlyArray<number>): string | undefined => {
  if (embedded.test(group.join(","))) return dotted(group[6], group[7])
  // 6to4 carries it right after the prefix.
  return group[0] === 0x2002 ? dotted(group[1], group[2]) : undefined
}

// AWS, Google, Azure and most others answer on 169.254.169.254. The rest are Alibaba, Oracle and Azure's own host.
const blockedAddress = /^(?:169\.254\.\d+\.\d+|100\.100\.100\.200|192\.0\.0\.192|168\.63\.129\.16)$/
// `google.internal` alone would become the metadata host through a virtual-host bucket called `metadata`.
const blockedName =
  /^(?:(?:metadata\.)?google\.internal|(?:metadata\.)?goog|metadata|instance-data(?:\.ec2\.internal)?|metadata\.azure\.internal)$/

const isBlockedGroup = (group: ReadonlyArray<number>) => {
  const text = group.map((value) => value.toString(16)).join(":")
  return (
    /^fe[89ab]/.test(text.padStart(4, "0")) || text === "fd00:ec2:0:0:0:0:0:254" || text === "fd20:ce:0:0:0:0:0:254"
  )
}

/**
 * True for link-local and cloud metadata hosts, which would hand out the server's own cloud credentials. `URL` first
 * turns decimal, octal, hex and full-width spellings into one form. A public DNS name that resolves to such an
 * address is not caught here.
 */
export const IsBlockedEndpoint = (endpoint: string): boolean => {
  const host = new URL(endpoint).hostname.replace(/\.$/, "")
  const group = groupOf(host)
  if (!group) return blockedAddress.test(host) || blockedName.test(host)
  return isBlockedGroup(group) || blockedAddress.test(inner(group) ?? "")
}

/**
 * Who a login attempt counts against. One IPv6 user owns a whole /64, so its last 64 bits prove nothing, and a
 * dual-stack socket reports IPv4 peers in mapped form.
 */
export const ClientKey = (client: string): string => {
  const url = `http://[${client}]`
  if (!URL.canParse(url)) return client
  const group = groupOf(new URL(url).hostname) ?? []
  return inner(group) ?? group.slice(0, 4).join(":")
}
