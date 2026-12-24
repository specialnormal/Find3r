import { BackblazeHost, CloudflareHost, Provider, ProviderPreset } from "@/shared/config/remote.config"

/** The part of a remote's form that a person copies from somewhere, as it was typed. */
export interface Typed {
  readonly provider: Provider
  readonly name: string
  readonly endpoint: string
  readonly region: string
  readonly bucket: string
}

/** The address that goes with this region, or nothing when only the user knows it. */
export const EndpointOf = (provider: Provider, region: string): string =>
  ProviderPreset[provider].endpoint.replace("{region}", region.trim())

const hostOf = (endpoint: string) => (URL.canParse(endpoint) ? new URL(endpoint).hostname : "")

const addressOf = (provider: Provider, typed: string) => {
  const text = typed.trim().replace(/\/+$/, "")
  if (provider === Provider.CLOUDFLARE_R2 && /^[0-9a-f]{32}$/i.test(text)) return `https://${text}${CloudflareHost}`
  return text === "" || text.includes("://") ? text : `https://${text}`
}

/**
 * Makes what people paste into what is meant: a bare host gets its scheme, a Cloudflare account ID its host, and a
 * bucket behind a Cloudflare address goes to the buckets. Backblaze has the region in its address. An address that is
 * `saved` already stays as it is and keeps its region, or a new name alone would ask for the key again.
 */
export const TidyForm = <A extends Typed>(form: A, saved: string | null = null): A => {
  let endpoint = form.endpoint.trim() === saved ? saved : addressOf(form.provider, form.endpoint)
  const isSaved = endpoint === saved
  let bucket = form.bucket
  let region = form.region.trim()
  const host = hostOf(endpoint)
  if (!isSaved && host.endsWith(CloudflareHost)) {
    const [, start, name] = /^([^/]+\/\/[^/]+)\/([^/?#]+)$/.exec(endpoint) ?? []
    if (start !== undefined && name !== undefined) {
      endpoint = start
      if (!bucket.split(/[\s,]+/).includes(name)) bucket = bucket.trim() === "" ? name : `${bucket.trim()}, ${name}`
    }
  }
  if (!isSaved && host.startsWith(BackblazeHost.START) && host.endsWith(BackblazeHost.END)) {
    region = host.slice(BackblazeHost.START.length, -BackblazeHost.END.length)
  }
  const own = form.provider === Provider.CUSTOM && host !== "" ? host : ProviderPreset[form.provider].label
  return { ...form, endpoint, bucket, region, name: form.name.trim() || own }
}
