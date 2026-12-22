import { expect, it } from "@effect/vitest"
import { Cause, Effect, Redacted } from "effect"

import { S3Error } from "@/server/adapter/s3.adapter"
import { ProviderReason } from "@/shared/config/error.config"
import { GuardState, Provider } from "@/shared/config/remote.config"

import { FenceError } from "./fence"
import {
  ConditionAnswer,
  Describe,
  Difference,
  GuardProblem,
  GuardTable,
  IsSilent,
  LiveError,
  OtherRegion,
  ReadSetting,
  RequireNoVersion,
  Scrub,
  SecretOf,
  Summary,
  Unanswered
} from "./live"
import { RunError } from "./run"

const file = `# Amazon
endpoint = https://s3.eu-west-1.amazonaws.com
region=eu-west-1
bucket=photo

access_key_id=AKIAEXAMPLE
secret_access_key=ab/cd+ef==
`

it.effect("reads one provider from its file", () =>
  Effect.gen(function* () {
    const setting = yield* ReadSetting(Provider.AWS, file)
    expect(setting).toMatchObject({
      endpoint: "https://s3.eu-west-1.amazonaws.com",
      region: "eu-west-1",
      bucket: "photo"
    })
    expect(Redacted.value(setting.secret_access_key)).toBe("ab/cd+ef==")
    expect(setting.session_token).toBeUndefined()
    expect(
      Redacted.value((yield* ReadSetting(Provider.AWS, `${file}session_token=t0k`)).session_token ?? Redacted.make(""))
    ).toBe("t0k")
  })
)

it.effect("names the line or the field that is wrong, and never its content", () =>
  Effect.gen(function* () {
    const problem = (text: string) => Effect.map(Effect.flip(ReadSetting(Provider.AWS, text)), ({ message }) => message)
    expect(yield* problem(file.replace(/^bucket=.*$/m, ""))).toBe("bucket is missing or not usable.")
    expect(yield* problem(file.replace("https://", "ftp://"))).toBe("endpoint is missing or not usable.")
    expect(yield* problem(`${file}hunter2`)).toBe("Line 8 is not name=value.")
    expect(yield* problem(`${file}hunter2=x`)).toBe("Line 8 has a name that is not known.")
    expect(yield* problem(file.replace("ab/cd", "ab cd"))).toBe("secret_access_key is missing or not usable.")
  })
)

it.effect("takes a key for R2 only when it leads to Cloudflare", () =>
  Effect.gen(function* () {
    const account = "0123456789abcdef0123456789abcdef"
    const ask = (endpoint: string, provider: Provider = Provider.CLOUDFLARE_R2) =>
      ReadSetting(provider, file.replace("https://s3.eu-west-1.amazonaws.com", endpoint)).pipe(
        Effect.match({ onFailure: ({ message }) => message, onSuccess: () => "go on" })
      )
    for (const host of [`${account}.r2.cloudflarestorage.com`, `${account}.eu.r2.cloudflarestorage.com`]) {
      expect(yield* ask(`https://${host}`)).toBe("go on")
      expect(yield* ask(`https://${host}/`)).toBe("go on")
    }
    for (const wrong of [
      `http://${account}.r2.cloudflarestorage.com`,
      `https://${account}.r2.cloudflarestorage.com:8443`,
      `https://${account}.r2.cloudflarestorage.com.example.com`,
      `https://${account}.evilr2.cloudflarestorage.com`,
      `https://photo.${account}.r2.cloudflarestorage.com`,
      "https://r2.cloudflarestorage.com",
      "https://s3.eu-west-1.amazonaws.com",
      "http://localhost:7070"
    ]) {
      expect(yield* ask(wrong)).toMatch(/^endpoint must be .*r2\.cloudflarestorage\.com/)
    }
    expect(yield* ask("http://localhost:7070", Provider.AWS)).toBe("go on")
  })
)

it.effect("says to remove a path, as Cloudflare's dashboard adds the bucket to the endpoint", () =>
  Effect.gen(function* () {
    for (const [provider, host] of [
      [Provider.CLOUDFLARE_R2, "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"],
      [Provider.AWS, "s3.eu-west-1.amazonaws.com"]
    ] as const) {
      for (const path of ["/photo", "/photo/", "//photo"]) {
        const text = file.replace("https://s3.eu-west-1.amazonaws.com", `https://${host}${path}`)
        const { message } = yield* Effect.flip(ReadSetting(provider, text))
        expect(message).toBe(
          "endpoint has a path. Remove everything after the host name. The bucket has a line of its own."
        )
      }
    }
  })
)

it.effect("takes every value from the file out of a text", () =>
  Effect.gen(function* () {
    const scrub = Scrub(SecretOf(yield* ReadSetting(Provider.AWS, `${file}session_token=t0ken/x`)))
    const text = scrub(
      "GET https://photo.s3.eu-west-1.amazonaws.com/a?X=AKIAEXAMPLE%2F2026 ab/cd+ef== ab%2Fcd%2Bef%3D%3D t0ken/x https://s3.eu-west-1.amazonaws.com/photo/a"
    )
    expect(text).not.toMatch(/photo|s3\.eu|AKIA|ab\/cd|ab%2F|t0ken/)
    expect(text).toContain("GET https://")
    expect(scrub("nothing to hide")).toBe("nothing to hide")
  })
)

it("compares what a provider did with what the app concluded", () => {
  const line = { request: "PutObject", header: "if-none-match", status: 412, code: "PreconditionFailed" }
  const refused = { ...line, answer: ConditionAnswer.ENFORCED }
  const ignored = { ...line, status: 200, code: undefined, answer: ConditionAnswer.IGNORED }
  const unknown = { ...line, status: 501, code: "NotImplemented", answer: ConditionAnswer.REFUSED }
  expect(GuardProblem([refused, refused], GuardState.PROVEN)).toBeUndefined()
  expect(GuardProblem([refused, ignored], GuardState.UNSUPPORTED)).toBeUndefined()
  expect(GuardProblem([unknown], GuardState.UNSUPPORTED)).toBeUndefined()
  expect(GuardProblem([refused, ignored], GuardState.PROVEN)).toContain("says proven")
  expect(GuardProblem([refused], GuardState.UNKNOWN)).toContain("says unknown")
  expect(
    GuardTable([
      { ...refused, guard: GuardState.PROVEN },
      { ...ignored, guard: GuardState.UNSUPPORTED }
    ])
  ).toBe(
    [
      "request    condition      answer                  effect    app",
      "PutObject  if-none-match  412 PreconditionFailed  enforced  proven",
      "PutObject  if-none-match  200                     ignored   unsupported"
    ].join("\n")
  )
})

it("tells what a false condition did", () => {
  expect(ConditionAnswer.of(undefined)).toBe("ignored")
  expect(ConditionAnswer.of(ProviderReason.PRECONDITION_FAILED)).toBe("enforced")
  expect(ConditionAnswer.of(ProviderReason.CONDITION_UNSUPPORTED)).toBe("refused")
  expect(ConditionAnswer.of(ProviderReason.TIMEOUT)).toBeUndefined()
})

it("finds a host of another region on AWS only", () => {
  expect(OtherRegion("https://s3.eu-west-1.amazonaws.com", "eu-west-1")).toBe("https://s3.us-east-1.amazonaws.com")
  expect(OtherRegion("https://s3.us-east-1.amazonaws.com", "us-east-1")).toBe("https://s3.eu-west-1.amazonaws.com")
  expect(OtherRegion("https://abc.r2.cloudflarestorage.com", "auto")).toBeUndefined()
})

it("describes a failure by its facts, and quotes nothing that a provider wrote", () => {
  const s3 = { _tag: "S3Error", reason: "access-denied", status: 403, code: "AccessDenied", detail: "putObject failed" }
  expect(Describe(s3)).toBe("S3Error access-denied 403 AccessDenied putObject failed")
  expect(Describe({ _tag: "OriginError", status: 403, code: "Denied", message: "PUT: key AKIA" })).toBe(
    "OriginError 403 Denied"
  )
  expect(Describe(new LiveError({ message: "keys: expected 1" }))).toBe("keys: expected 1")
  expect(Describe(new FenceError({ message: "The key cannot list objects." }))).toBe("The key cannot list objects.")
  expect(Describe(new RunError({ message: "the job ended as failed" }))).toBe("the job ended as failed")
  expect(Describe(new TypeError("secret"))).toBe("TypeError")
  expect(Describe("secret")).toBe("something unexpected")
})

it.effect("goes on only when the bucket certainly never kept versions", () =>
  Effect.gen(function* () {
    const page = (inner: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${inner}</VersioningConfiguration>`
    const answer = (status: number, body: string, code?: string) => ({ status, body, code })
    const ask = (provider: Provider, given: ReturnType<typeof answer>) =>
      Effect.match(RequireNoVersion(provider, given), { onFailure: ({ message }) => message, onSuccess: () => "go on" })

    for (const provider of [Provider.AWS, Provider.CLOUDFLARE_R2]) {
      expect(yield* ask(provider, answer(200, page("")))).toBe("go on")
      expect(yield* ask(provider, answer(200, "<VersioningConfiguration/>"))).toBe("go on")
      expect(yield* ask(provider, answer(200, page("\n  ")))).toBe("go on")
      for (const strange of ["<Error>Unknown</Error>", "<MfaDelete>Disabled</MfaDelete>", "Unknown"]) {
        expect(yield* ask(provider, answer(200, page(strange)))).toContain("does not say")
      }
      expect(yield* ask(provider, answer(200, page("<Status>Enabled</Status>")))).toContain("keeps old versions")
      expect(yield* ask(provider, answer(200, page("<Status>Suspended</Status>")))).toContain("keeps old versions")
      for (const code of ["InvalidAccessKeyId", "SignatureDoesNotMatch", undefined]) {
        expect(yield* ask(provider, answer(403, "", code))).toContain("Nothing was written")
      }
      expect(yield* ask(provider, answer(401, "", "AccessDenied"))).toContain("Nothing was written")
      expect(yield* ask(provider, answer(200, "<html>Sign in</html>"))).toContain("Nothing was written")
      expect(yield* ask(provider, answer(200, ""))).toContain("Nothing was written")
      expect(yield* ask(provider, answer(204, page("")))).toContain("Nothing was written")
      expect(yield* ask(provider, answer(500, page("")))).toContain("Nothing was written")
    }
    expect(yield* ask(Provider.AWS, answer(403, "", "AccessDenied"))).toMatch(
      /403 AccessDenied.*s3:GetBucketVersioning/
    )
    // R2 has no versions. It answers a key for objects with a refusal, and may say that it does not know the question.
    expect(yield* ask(Provider.CLOUDFLARE_R2, answer(403, "", "AccessDenied"))).toBe("go on")
    expect(yield* ask(Provider.CLOUDFLARE_R2, answer(501, "", "NotImplemented"))).toBe("go on")
    expect(yield* ask(Provider.CLOUDFLARE_R2, answer(501, ""))).toBe("go on")
    expect(yield* ask(Provider.CLOUDFLARE_R2, answer(400, "", "NotImplemented"))).toBe("go on")
    expect(yield* ask(Provider.AWS, answer(501, "", "NotImplemented"))).toContain("Nothing was written")
  })
)

it("prints only what differs between two lists", () => {
  const many = Array.from({ length: 60 }, (_, index) => `key/${index}`)
  expect(Difference(many, many)).toBeUndefined()
  expect(Difference([...many, "key/new"], [...many, "key/gone"])).toBe('missing "key/gone"; unexpected "key/new"')
  expect(Difference(["b", "a", "c"], ["a", "b", "c"])).toBe('the order differs from place 1 on: "b" instead of "a"')
  expect(Difference(["a", "a"], ["a"])).toBe('unexpected "a"')
  expect(Difference([], many)).toMatch(/^missing "key\/0", .*"key\/9" and 50 more$/)
})

it("names the silence of a provider and the size of the copy", () => {
  const error = (reason: ProviderReason) =>
    new S3Error({ operation: "copyObject", reason, detail: "copyObject failed" })
  const size = 6 * 1024 * 1024
  expect(Describe(Unanswered(size)(error(ProviderReason.TIMEOUT)))).toBe(
    "The provider did not answer a copy of 6 MB. Smaller copies may still work. Look at its status page and try again later."
  )
  const other = error(ProviderReason.ACCESS_DENIED)
  expect(Unanswered(size)(other)).toBe(other)
})

it("tells a provider that never answers from a check that fails", () => {
  const error = (reason: ProviderReason) =>
    new S3Error({ operation: "copyObject", reason, detail: "copyObject failed" })
  expect(IsSilent(error(ProviderReason.TIMEOUT))).toBe(true)
  expect(IsSilent(Unanswered(1024)(error(ProviderReason.TIMEOUT)))).toBe(true)
  // The time limit of a whole check may as well mean that the app hangs.
  for (const other of [
    error(ProviderReason.UNREACHABLE),
    new LiveError({ message: "keys: missing a" }),
    new Cause.TimeoutError(),
    undefined
  ]) {
    expect(IsSilent(other)).toBe(false)
  }
})

it("lists checks without an answer apart from failed ones, and counts both", () => {
  expect(Summary([])).toBeUndefined()
  expect(Summary([{ name: "aws region", silent: false }])).toBe("1 check did not pass.\n  failed: aws region")
  expect(
    Summary([
      { name: "r2 guards", silent: true },
      { name: "aws region", silent: false },
      { name: "r2 multipart and abort", silent: true }
    ])
  ).toBe("3 checks did not pass.\n  failed: aws region\n  provider did not answer: r2 guards, r2 multipart and abort")
  expect(Summary([{ name: "r2 guards", silent: true }])).toBe(
    "1 check did not pass.\n  provider did not answer: r2 guards"
  )
})
