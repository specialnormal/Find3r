import { expect, it } from "vitest"

import { ProviderReason } from "@/shared/config/error.config"

import { ReasonOf } from "./fault.adapter"

const base = { missing: ProviderReason.NO_SUCH_KEY, write: false, conditional: false }

it("trusts the provider's code before the status", () => {
  const reason = (code: string, status = 400) => ReasonOf({ ...base, status, code })
  expect(reason("NoSuchBucket", 404)).toBe(ProviderReason.NO_SUCH_BUCKET)
  expect(reason("RequestTimeTooSkewed", 403)).toBe(ProviderReason.CLOCK_SKEW)
  expect(reason("SignatureDoesNotMatch", 403)).toBe(ProviderReason.INVALID_CREDENTIAL)
  expect(reason("InternalError", 200)).toBe(ProviderReason.INTERNAL)
  expect(reason("SlowDown", 200)).toBe(ProviderReason.THROTTLED)
  expect(reason("ConditionalRequestConflict", 409)).toBe(ProviderReason.PRECONDITION_FAILED)
  // An object's own prototype must not answer for a code.
  expect(reason("constructor", 403)).toBe(ProviderReason.ACCESS_DENIED)
})

it("falls back to the status, since HEAD has no body", () => {
  const reason = (status: number) => ReasonOf({ ...base, status })
  expect([301, 307, 403, 404, 405, 408, 412, 413, 416, 429, 500, 501, 503].map(reason)).toEqual([
    "wrong-region",
    "wrong-region",
    "access-denied",
    "no-such-key",
    "not-implemented",
    "timeout",
    "precondition-failed",
    "too-large",
    "invalid-range",
    "throttled",
    "internal",
    "not-implemented",
    "throttled"
  ])
})

it("calls a write unknown when only a gateway answered", () => {
  expect(ReasonOf({ ...base, status: 504 })).toBe(ProviderReason.INTERNAL)
  expect(ReasonOf({ ...base, status: 504, write: true })).toBe(ProviderReason.TIMEOUT)
  expect(ReasonOf({ ...base, status: 502, write: true })).toBe(ProviderReason.TIMEOUT)
})

it("blames the conditional header only for a 501 or an unexplained 400", () => {
  const reason = (status: number, code?: string) =>
    ReasonOf({ ...base, status, conditional: true, ...(code === undefined ? {} : { code }) })
  expect(reason(501, "NotImplemented")).toBe(ProviderReason.CONDITION_UNSUPPORTED)
  expect(reason(400, "InvalidArgument")).toBe(ProviderReason.CONDITION_UNSUPPORTED)
  expect(reason(400, "InvalidPart")).toBe(ProviderReason.INVALID_PART)
  expect(reason(412, "PreconditionFailed")).toBe(ProviderReason.PRECONDITION_FAILED)
  expect(ReasonOf({ ...base, status: 400, code: "InvalidArgument" })).toBe(ProviderReason.INTERNAL)
})

it("tells a bad credential from a denial, where Garage uses one code for both", () => {
  const reason = (message: string, code = "AccessDenied") => ReasonOf({ ...base, status: 403, code, message })
  expect(reason("Forbidden: Invalid signature")).toBe(ProviderReason.INVALID_CREDENTIAL)
  expect(reason("Forbidden: No such key: GKffffffffffffffffffffffff")).toBe(ProviderReason.INVALID_CREDENTIAL)
  // Genuine denials by Garage, AWS and Versity, and a message that only quotes the words.
  expect(reason("Forbidden: Operation is not allowed for this key.")).toBe(ProviderReason.ACCESS_DENIED)
  expect(reason("Access Denied.")).toBe(ProviderReason.ACCESS_DENIED)
  expect(reason("User: x is not authorized to perform: s3:ListAllMyBuckets")).toBe(ProviderReason.ACCESS_DENIED)
  expect(reason("Denied for prefix Forbidden: No such key: x")).toBe(ProviderReason.ACCESS_DENIED)
  expect(reason("Forbidden: No such key: x", "NoSuchBucket")).toBe(ProviderReason.NO_SUCH_BUCKET)
})
