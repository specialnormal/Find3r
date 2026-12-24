import { ReleaseUrl } from "@/shared/config/update.config"

const Version = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/

/** The version in the address that the newest release leads to. */
export const VersionOf = (location: string | null): string | undefined => {
  if (!location?.startsWith(ReleaseUrl.TAG)) return undefined
  const version = location.slice(ReleaseUrl.TAG.length)
  return Version.test(version) ? version : undefined
}
