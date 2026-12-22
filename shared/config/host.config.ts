/** True for names and addresses that never leave this machine. Accepts a bracketed IPv6 host as URLs write it. */
export const IsLoopback = (host: string): boolean =>
  /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i.test(host)
