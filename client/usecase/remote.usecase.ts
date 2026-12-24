import { Effect, Redacted, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"

import { BucketCopyQuery, BucketQuery, ConnectRemote, SaveRemote } from "@/client/repository/remote.repository"
import { IsLoopback } from "@/shared/config/host.config"
import {
  Addressing,
  Ask,
  ConnectAdvice,
  Provider,
  ProviderPreset,
  RemoteLimit,
  RemoteState,
  RemoteWarning
} from "@/shared/config/remote.config"
import type { ValueOf } from "@/shared/config/value.config"
import { BucketName } from "@/shared/dto/key.dto"
import { Location } from "@/shared/dto/object.dto"
import { Credential, Endpoint, Remote, type RemoteDraft, RemoteId, RemoteSetting } from "@/shared/dto/remote.dto"

import { EndpointOf, TidyForm } from "./address.usecase"
import { Carry } from "./carry.usecase"
import { FailureText, type FinderFailure } from "./failure.usecase"

const Secret = Schema.Redacted(Schema.String)
const blank = Redacted.make("")

export const TextField = {
  NAME: "name",
  ENDPOINT: "endpoint",
  REGION: "region",
  BUCKET: "bucket"
} as const
export const SecretField = {
  ACCESS_KEY: "accessKeyId",
  SECRET_KEY: "secretAccessKey",
  SESSION_TOKEN: "sessionToken"
} as const

export const RemoteForm = Schema.Struct({
  provider: Schema.Enum(Provider),
  addressing: Schema.Enum(Addressing),
  name: Schema.String,
  endpoint: Schema.String,
  region: Schema.String,
  /** Names separated by spaces, commas or new lines. */
  bucket: Schema.String,
  accessKeyId: Secret,
  secretAccessKey: Secret,
  sessionToken: Secret
})
export interface RemoteForm extends Schema.Schema.Type<typeof RemoteForm> {}

export type RemoteProblem = Partial<Record<keyof RemoteForm, string>>

const preset = (provider: Provider): Pick<RemoteForm, "addressing" | "endpoint" | "provider" | "region"> => {
  const { addressing, region } = ProviderPreset[provider]
  return { provider, addressing, region, endpoint: EndpointOf(provider, region) }
}

export const FormOf = (remote: Remote | null): RemoteForm => {
  const secret = { accessKeyId: blank, secretAccessKey: blank, sessionToken: blank }
  if (remote?.state !== RemoteState.READY) return { ...preset(Provider.AWS), ...secret, name: "", bucket: "" }
  const { addressing, bucket, endpoint, name, provider, region } = remote.setting
  return { ...secret, addressing, endpoint, name, provider, region, bucket: bucket.join(", ") }
}

/** Fills in the preset's defaults, but never writes over an address the user has typed. */
export const ChooseProvider = (form: RemoteForm, provider: Provider): RemoteForm => {
  const untouched = form.endpoint === "" || form.endpoint === EndpointOf(form.provider, form.region)
  return { ...form, provider, ...(untouched ? preset(provider) : {}) }
}

/** The preset's address has the region in it, so it follows. One that the user has typed stays. */
export const ChangeText = (form: RemoteForm, field: ValueOf<typeof TextField>, value: string): RemoteForm => {
  const follows = field === TextField.REGION && form.endpoint === EndpointOf(form.provider, form.region)
  return { ...form, ...(follows ? { endpoint: EndpointOf(form.provider, value) } : {}), [field]: value }
}

const nameOf = (text: string) => text.split(/[\s,]+/).filter((one) => one !== "")
const trimmed = (secret: Redacted.Redacted<string>) => Redacted.make(Redacted.value(secret).trim())
const filled = (secret: Redacted.Redacted<string>) => Redacted.value(trimmed(secret)) !== ""

/** Whether something that is not asked for differs from what the provider needs, so that it has to be seen. */
export const HasOwn = ({ addressing, endpoint, provider, region, sessionToken }: RemoteForm): boolean => {
  const { addressing: usual, ask, region: common } = ProviderPreset[provider]
  const isAsked = (one: Ask) => ask.some((each) => each === one)
  return (
    addressing !== usual ||
    filled(sessionToken) ||
    (!isAsked(Ask.ENDPOINT) && endpoint !== EndpointOf(provider, region)) ||
    (!isAsked(Ask.REGION) &&
      region !== common &&
      region !== TidyForm({ provider, endpoint, region, name: "", bucket: "" }).region)
  )
}

/** Whether the stored secret no longer fits, so it has to be typed again. */
export const NeedSecret = (form: RemoteForm, remote: Remote | null): boolean => {
  if (remote?.state !== RemoteState.READY || !remote.hasSecret) return true
  const { addressing, endpoint, region } = remote.setting
  return form.endpoint.trim() !== endpoint || form.region.trim() !== region || form.addressing !== addressing
}

/** Object bytes would cross the network unencrypted. */
export const IsPlain = ({ endpoint }: Pick<RemoteForm, "endpoint">) =>
  URL.canParse(endpoint) && new URL(endpoint).protocol === "http:" && !IsLoopback(new URL(endpoint).hostname)

export const CheckForm = (form: RemoteForm, remote: Remote | null): RemoteProblem => {
  const problem: { -readonly [Key in keyof RemoteForm]?: string } = {}
  if (form.name.trim() === "") problem.name = "Enter a name."
  else if (form.name.trim().length > RemoteLimit.NAME) problem.name = `Use at most ${RemoteLimit.NAME} characters.`
  if (/[{}]/.test(form.endpoint)) problem.endpoint = "Replace the part in braces with your own."
  else if (!Schema.is(Endpoint)(form.endpoint.trim())) {
    problem.endpoint = "Enter an address such as https://s3.example.com, without a user name, “?” or “#”."
  }
  if (form.region.trim() === "") problem.region = "Enter a region."
  const wrong = nameOf(form.bucket).find((name) => !Schema.is(BucketName)(name))
  if (wrong !== undefined) problem.bucket = `“${wrong}” is not a bucket name.`
  const typed = filled(form.accessKeyId) || filled(form.secretAccessKey) || filled(form.sessionToken)
  if (typed || NeedSecret(form, remote)) {
    const again = remote?.state === RemoteState.READY && remote.hasSecret && !typed
    const why = again ? "The connection has changed. Enter the key again." : undefined
    if (!filled(form.accessKeyId)) problem.accessKeyId = why ?? "Enter the access key ID."
    if (!filled(form.secretAccessKey)) problem.secretAccessKey = why ?? "Enter the secret access key."
  }
  return problem
}

/** The request for a form without problems. Leaving the key fields empty keeps the stored key. */
export const DraftOf = (id: RemoteId, form: RemoteForm): RemoteDraft => {
  const setting = RemoteSetting.make({
    id,
    name: form.name.trim(),
    provider: form.provider,
    endpoint: form.endpoint.trim(),
    region: form.region.trim(),
    addressing: form.addressing,
    bucket: nameOf(form.bucket).map((name) => BucketName.make(name))
  })
  if (!filled(form.accessKeyId)) return { setting }
  // White space around it comes from copying, and none belongs to a key.
  const accessKeyId = trimmed(form.accessKeyId)
  const secretAccessKey = trimmed(form.secretAccessKey)
  const sessionToken = trimmed(form.sessionToken)
  return {
    setting,
    credential: Credential.make({ accessKeyId, secretAccessKey, ...(filled(sessionToken) ? { sessionToken } : {}) })
  }
}

export const WarningOf = {
  [RemoteWarning.PLAIN_HTTP]: "Files travel unencrypted, because this address uses plain HTTP."
} as const satisfies Record<RemoteWarning, string>

/** What went wrong, for whoever still has the form open. */
export const ConnectText = (failure: FinderFailure, { endpoint, provider }: RemoteForm): string => {
  if (failure._tag !== "ProviderError") return FailureText(failure)
  const advice = Object.entries(ConnectAdvice).find(([reason]) => reason === failure.reason)?.[1].web
  if (advice === undefined) return FailureText(failure)
  const host = URL.canParse(endpoint) ? new URL(endpoint).hostname : endpoint
  return advice.replace("{provider}", ProviderPreset[provider].called).replace("{host}", host)
}

export const RemoteFormMessage = UiSchema.TaggedEnum({
  Identified: { id: RemoteId },
  ChoseProvider: { provider: Schema.Enum(Provider) },
  ChoseAddressing: { addressing: Schema.Enum(Addressing) },
  ChangedText: { field: Schema.Enum(TextField), value: Schema.String },
  ChangedSecret: { field: Schema.Enum(SecretField), value: Secret },
  ToggledAdvanced: {},
  /** Saves what the provider has accepted. */
  RequestedSave: {},
  /** Saves although the provider could not be asked, as with a VPN that is off. */
  RequestedAnyway: {},
  Saved: { remote: Remote },
  Failed: { text: Schema.String, anyway: Schema.Boolean },
  Expired: {}
})

export const RemoteFormEvent = UiSchema.TaggedEnum({ Saved: { remote: Remote }, Expired: {} })

/** One id for the life of the form, so saving again after a lost reply updates the same remote. */
const IdentifyRemote = Command.make("IdentifyRemote", {}, () =>
  Effect.sync(() => RemoteFormMessage.Identified({ id: RemoteId.make(crypto.randomUUID()) }))
)

const RemoteFormDef = Component.define({
  name: "RemoteForm",
  props: Schema.Struct({ remote: Schema.NullOr(Remote) }),
  model: Schema.Struct({
    id: Schema.NullOr(RemoteId),
    form: RemoteForm,
    /** Problems show only after the first attempt. */
    tried: Schema.Boolean,
    busy: Schema.Boolean,
    problem: Schema.NullOr(Schema.String),
    /** The provider was the problem, so it may still be saved. */
    anyway: Schema.Boolean,
    advanced: Schema.Boolean
  }),
  message: RemoteFormMessage,
  events: RemoteFormEvent,
  restore: false
})

const submit = RemoteFormDef.update(($, message) => {
  const { busy, id } = $.model
  if (busy || id === null) return $.model
  const { remote } = $.props
  const form = TidyForm($.model.form, remote?.state === RemoteState.READY ? remote.setting.endpoint : null)
  const next = $.evolve({ tried: true, problem: null, anyway: false, form: () => form })
  if (Object.keys(CheckForm(form, remote)).length > 0) return next
  const draft = DraftOf(id, form)
  const onSuccess = (saved: Remote) => RemoteFormMessage.Saved({ remote: saved })
  const onFailure = (failure: FinderFailure) =>
    failure._tag === "SessionExpired"
      ? RemoteFormMessage.Expired()
      : RemoteFormMessage.Failed({ text: ConnectText(failure, form), anyway: failure._tag === "ProviderError" })
  const asked = next.evolve({ busy: true })
  return message._tag === "RequestedAnyway"
    ? asked.run(Command.match(SaveRemote.make(draft), { onSuccess, onFailure }))
    : asked.run(Command.match(ConnectRemote.make(draft), { onSuccess, onFailure }))
})

const changeForm = (form: RemoteForm, message: typeof RemoteFormMessage.Type): RemoteForm => {
  switch (message._tag) {
    case "ChoseProvider":
      return ChooseProvider(form, message.provider)
    case "ChoseAddressing":
      return { ...form, addressing: message.addressing }
    case "ChangedText":
      return ChangeText(form, message.field, message.value)
    case "ChangedSecret":
      return { ...form, [message.field]: message.value }
    default:
      return form
  }
}
/** Not while the provider is asked: its answer is about the form as it was, and so is "Save Anyway". */
const edit = RemoteFormDef.update(($, message) =>
  $.model.busy ? $.model : $.evolve({ form: (form) => changeForm(form, message), anyway: false })
)

/** Adding and editing a remote. The secret goes one way: it is typed, sent and forgotten, never shown again. */
export const RemoteFormLogic = RemoteFormDef.logic({
  init: ($) => {
    const { remote } = $.props
    const start = $.set({
      id: remote?.id ?? null,
      form: FormOf(remote),
      tried: false,
      busy: false,
      problem: null,
      anyway: false,
      advanced: false
    })
    return remote ? start : start.run(IdentifyRemote.make())
  },
  update: {
    Identified: ($, { id }) => $.evolve({ id }),
    ChoseProvider: edit,
    ChoseAddressing: edit,
    ChangedText: edit,
    ChangedSecret: edit,
    ToggledAdvanced: ($) => $.evolve({ advanced: (open) => !open }),
    RequestedSave: submit,
    RequestedAnyway: submit,
    Saved: ($, { remote }) =>
      $.evolve({
        busy: false,
        form: (form) => ({ ...form, accessKeyId: blank, secretAccessKey: blank, sessionToken: blank })
      }).emit(RemoteFormEvent.Saved({ remote })),
    Failed: ($, { anyway, text }) => $.evolve({ busy: false, problem: text, anyway }),
    Expired: ($) => $.evolve({ busy: false }).emit(RemoteFormEvent.Expired())
  }
})

export const BucketListMessage = UiSchema.TaggedEnum({ Toggled: {} })

/** The buckets below one remote in the sidebar. They are asked for only while the remote is unfolded. `place` is the open folder. */
export const BucketListLogic = Component.define({
  name: "BucketList",
  /** `carry` is what is dragged, because a bucket takes rows. */
  props: Schema.Struct({
    remote: Remote,
    edition: Schema.Int,
    place: Schema.NullOr(Location),
    carry: Schema.NullOr(Carry)
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: BucketListMessage,
  queries: {
    bucket: {
      query: BucketQuery,
      args: ({ model, props }) =>
        model.open && props.remote.state === RemoteState.READY
          ? { remoteId: props.remote.id, edition: props.edition }
          : undefined,
      dropPrevious: true
    },
    copy: {
      query: BucketCopyQuery,
      args: ({ model, props }) =>
        model.open && props.remote.state === RemoteState.READY
          ? { remoteId: props.remote.id, edition: props.edition }
          : undefined,
      dropPrevious: true
    }
  },
  restore: false
}).logic({
  init: () => ({ open: true }),
  update: { Toggled: ($) => $.evolve({ open: (open) => !open }) }
})
