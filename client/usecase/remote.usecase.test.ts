import { expect, it } from "@effect/vitest"
import { Effect, Redacted } from "effect"
import { Story } from "effect/ui/testing"

import { SampleRemoteId } from "@/client/adapter/finder.memory.adapter"
import { ConnectRemote, SaveRemote } from "@/client/repository/remote.repository"
import { ProviderReason, RemoteReason } from "@/shared/config/error.config"
import { Addressing, Provider, RemoteState } from "@/shared/config/remote.config"
import { ProviderError, RemoteInvalid, SessionExpired } from "@/shared/dto/error.dto"
import type { Remote } from "@/shared/dto/remote.dto"

import {
  CheckForm,
  ChangeText,
  ChooseProvider,
  ConnectText,
  DraftOf,
  FormOf,
  HasOwn,
  IsPlain,
  NeedSecret,
  RemoteFormEvent,
  RemoteFormLogic,
  RemoteFormMessage,
  SecretField,
  TextField
} from "./remote.usecase"

const M = RemoteFormMessage
const remote: Remote = {
  state: RemoteState.READY,
  id: SampleRemoteId,
  setting: {
    id: SampleRemoteId,
    name: "NAS",
    provider: Provider.MINIO,
    endpoint: "http://nas.local:9000",
    region: "us-east-1",
    addressing: Addressing.PATH,
    bucket: []
  },
  hasSecret: true,
  warning: []
}
const secret = Redacted.make("s3cret")
const complete = {
  ...FormOf(null),
  name: " Photos ",
  bucket: "one, two\nthree",
  accessKeyId: Redacted.make("AK"),
  secretAccessKey: secret
}

it("fills in a preset but keeps an address the user typed", () => {
  const start = FormOf(null)
  expect(start.endpoint).toBe("https://s3.us-east-1.amazonaws.com")
  const minio = ChooseProvider(start, Provider.MINIO)
  expect(minio).toMatchObject({ endpoint: "", addressing: Addressing.PATH })
  const typed = { ...minio, endpoint: "http://10.0.0.2:9000" }
  expect(ChooseProvider(typed, Provider.GARAGE)).toMatchObject({ provider: Provider.GARAGE, endpoint: typed.endpoint })
})

it("keeps the region in a preset's address, and leaves a typed address alone", () => {
  const start = FormOf(null)
  const near = ChangeText(start, TextField.REGION, "ap-southeast-1 ")
  expect(near).toMatchObject({ region: "ap-southeast-1 ", endpoint: "https://s3.ap-southeast-1.amazonaws.com" })
  const typing = ["", "e", "eu-west-1"].reduce((form, value) => ChangeText(form, TextField.REGION, value), near)
  expect(typing.endpoint).toBe("https://s3.eu-west-1.amazonaws.com")
  expect(ChooseProvider(typing, Provider.BACKBLAZE_B2)).toMatchObject({
    region: "us-west-004",
    endpoint: ""
  })
  const typed = ChangeText(start, TextField.ENDPOINT, "https://s3.example.com")
  expect(ChangeText(typed, TextField.REGION, "eu-west-1").endpoint).toBe("https://s3.example.com")
})

it("names every problem next to its field", () => {
  expect(CheckForm({ ...FormOf(null), region: "", bucket: "ok-name a!" }, null)).toEqual({
    name: "Enter a name.",
    region: "Enter a region.",
    bucket: "“a!” is not a bucket name.",
    accessKeyId: "Enter the access key ID.",
    secretAccessKey: "Enter the secret access key."
  })
  expect(CheckForm({ ...complete, endpoint: "http://{host}:9000" }, null).endpoint).toContain("braces")
  expect(CheckForm({ ...complete, endpoint: "https://user:pw@host" }, null).endpoint).toContain("without a user name")
  expect(CheckForm({ ...complete, name: "x".repeat(101) }, null).name).toContain("100")
  expect(CheckForm(complete, null)).toEqual({})
})

it("asks for the key again only when the connection changed", () => {
  const form = FormOf(remote)
  expect(NeedSecret(form, remote)).toBe(false)
  expect(CheckForm({ ...form, name: "Renamed" }, remote)).toEqual({})
  expect(DraftOf(SampleRemoteId, form)).not.toHaveProperty("credential")
  expect(CheckForm({ ...form, endpoint: "https://nas.local" }, remote).secretAccessKey).toContain("Enter the key again")
  expect(CheckForm({ ...form, accessKeyId: secret }, remote)).toEqual({
    secretAccessKey: "Enter the secret access key."
  })
})

it("builds the request from trimmed text and separate bucket names", () => {
  const draft = DraftOf(SampleRemoteId, complete)
  expect(draft.setting).toMatchObject({ name: "Photos", bucket: ["one", "two", "three"] })
  expect(draft.credential?.secretAccessKey).toEqual(secret)
  expect(draft.credential).not.toHaveProperty("sessionToken")
  expect(DraftOf(SampleRemoteId, { ...complete, sessionToken: secret }).credential?.sessionToken).toEqual(secret)
})

it("warns about plain HTTP beyond this machine", () => {
  expect(IsPlain({ endpoint: "http://nas.local:9000" })).toBe(true)
  expect(IsPlain({ endpoint: "http://localhost.evil.test" })).toBe(true)
  expect(IsPlain({ endpoint: "http://127.0.0.1.evil.test" })).toBe(true)
  expect(IsPlain({ endpoint: "http://127.0.0.1:9000" })).toBe(false)
  expect(IsPlain({ endpoint: "https://nas.local" })).toBe(false)
  expect(IsPlain({ endpoint: "nas" })).toBe(false)
})

it("says what a failure means for the form", () => {
  const failed = (reason: ProviderReason) => new ProviderError({ reason, detail: "Raw.", status: null })
  const form = { ...complete, provider: Provider.WASABI, endpoint: "https://s3.eu-central-1.wasabisys.com" }
  expect(ConnectText(failed(ProviderReason.INVALID_CREDENTIAL), form)).toBe(
    "Wasabi did not accept this key. Copy both parts again."
  )
  expect(ConnectText(failed(ProviderReason.UNREACHABLE), form)).toContain("s3.eu-central-1.wasabisys.com")
  expect(ConnectText(failed(ProviderReason.UNREACHABLE), { ...form, endpoint: "odd" })).toContain("reach odd.")
  expect(ConnectText(failed(ProviderReason.PROTOCOL), form)).toBe("Raw.")
  expect(ConnectText(new RemoteInvalid({ reason: RemoteReason.BUCKET, detail: "Name them." }), form)).toBe("Name them.")
})

it("shows what is not asked for only when it is unusual", () => {
  const start = FormOf(null)
  expect(HasOwn(start)).toBe(false)
  expect(HasOwn(ChangeText(start, TextField.REGION, "eu-west-1"))).toBe(false)
  expect(HasOwn({ ...start, endpoint: "https://s3.example.com" })).toBe(true)
  expect(HasOwn({ ...start, addressing: Addressing.PATH })).toBe(true)
  expect(HasOwn({ ...start, sessionToken: secret })).toBe(true)
  const backblaze = {
    ...ChooseProvider(start, Provider.BACKBLAZE_B2),
    endpoint: "https://s3.eu-central-003.backblazeb2.com"
  }
  expect(HasOwn({ ...backblaze, region: "eu-central-003" })).toBe(false)
  expect(HasOwn({ ...backblaze, region: "elsewhere" })).toBe(true)
})

it.effect("connects once and forgets the secret, but keeps it after a failure", () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RemoteFormLogic, { remote })
    story.send(M.ChangedText({ field: TextField.ENDPOINT, value: "nas.local " }))
    story.send(M.RequestedSave())
    expect(story.model).toMatchObject({ tried: true, busy: false, form: { endpoint: "https://nas.local" } })
    story.send(M.ChangedSecret({ field: SecretField.ACCESS_KEY, value: Redacted.make("AK") }))
    story.send(M.ChangedSecret({ field: SecretField.SECRET_KEY, value: secret }))

    story.send(M.RequestedSave()).send(M.RequestedSave()).expectExact(ConnectRemote)
    // What is being asked about stays as it is, so that "anyway" means the same.
    story.send(M.ChangedText({ field: TextField.ENDPOINT, value: "other.local" }))
    expect(story.model.form.endpoint).toBe("https://nas.local")
    story.fail(
      ConnectRemote,
      new ProviderError({ reason: ProviderReason.UNREACHABLE, detail: "No route.", status: null })
    )
    expect(story.model).toMatchObject({ busy: false, anyway: true, problem: expect.stringContaining("nas.local") })
    expect(story.model.form.secretAccessKey).toEqual(secret)

    story.send(M.RequestedAnyway())
    story.resolve(SaveRemote, remote).emitted(RemoteFormEvent.Saved({ remote }))
    expect(Redacted.value(story.model.form.secretAccessKey)).toBe("")
  })
)

it.effect("offers to save anyway only when the provider was the problem", () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RemoteFormLogic, { remote })
    story
      .send(M.RequestedSave())
      .fail(ConnectRemote, new RemoteInvalid({ reason: RemoteReason.BUCKET, detail: "Name them." }))
    expect(story.model).toMatchObject({ problem: "Name them.", anyway: false })
    story.send(M.ToggledAdvanced())
    expect(story.model.advanced).toBe(true)
    story.send(M.RequestedSave()).fail(ConnectRemote, new SessionExpired()).emitted(RemoteFormEvent.Expired())
  })
)
