import { expect, it } from "@effect/vitest"
import { UiRpc } from "effect/ui"

import { JobReason, ProviderReason, RemoteReason, StateReason, UploadReason } from "@/shared/config/error.config"
import {
  JobNotFound,
  JobRejected,
  ListingExpired,
  ManifestExpired,
  ObjectChanged,
  ObjectConflict,
  ObjectNotFound,
  ObjectUnaddressable,
  ProviderError,
  RemoteInvalid,
  RemoteNotFound,
  RevisionStale,
  SessionExpired,
  StateError,
  UploadNotFound,
  UploadRejected
} from "@/shared/dto/error.dto"
import { ObjectKey } from "@/shared/dto/key.dto"

import { FailureDetail, FailureText } from "./failure.usecase"

const key = ObjectKey.make("trip/%E0%B8%81.txt")
const provider = (reason: ProviderReason) => new ProviderError({ reason, detail: "The provider's words.", status: 400 })

it.each([
  [new UiRpc.UiRpcError({ kind: "SocketCloseError" }), "connection"],
  [new ObjectConflict({ key }), "“ก.txt” already exists"],
  [new ObjectNotFound({ key }), "“ก.txt” no longer exists"],
  [new ObjectChanged({ key }), "nothing was done"],
  [new ObjectUnaddressable({ key }), "cannot be reached safely"],
  [new RemoteNotFound({ remoteId: "x" }), "removed"],
  [new ListingExpired({ listingId: "x" }), "Try again"],
  [new RevisionStale({ listingId: "x", current: 2 }), "Try again"],
  [new ManifestExpired({ manifestId: "x" }), "Select the items again"],
  [new JobNotFound({ jobId: "x" }), "gone"],
  [new UploadNotFound({ uploadId: "x" }), "Choose the file again"],
  [new SessionExpired(), "Sign in again"],
  [new RemoteInvalid({ reason: RemoteReason.IN_USE, detail: "A job uses it." }), "A job uses it."],
  [new JobRejected({ reason: JobReason.EMPTY, detail: "Nothing." }), "Nothing."],
  [new UploadRejected({ reason: UploadReason.NAME, detail: "Bad name." }), "Bad name."],
  [new StateError({ reason: StateReason.WRITE, detail: "Disk full." }), "Disk full."]
])("$0._tag reads as a sentence", (failure, text) => {
  expect(FailureText(failure)).toContain(text)
  expect(FailureDetail(failure)).toBeNull()
})

it("turns common provider failures into advice and keeps the original words at hand", () => {
  expect(FailureText(provider(ProviderReason.WRONG_REGION))).toContain("another region")
  expect(FailureDetail(provider(ProviderReason.WRONG_REGION))).toBe("The provider's words.")
  expect(FailureText(provider(ProviderReason.INTERNAL))).toBe("The provider's words.")
  expect(FailureDetail(provider(ProviderReason.INTERNAL))).toBeNull()
})
