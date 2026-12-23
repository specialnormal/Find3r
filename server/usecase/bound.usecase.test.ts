import { Option } from "effect"
import { expect, it } from "vitest"

import { BucketName, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { DescribePreview } from "./bound.usecase"

it("gives another version to the same text in another compression, whatever the ETag says", () => {
  const key = ObjectKey.make("a.txt")
  const ref = { remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"), bucket: BucketName.make("photo"), key }
  const versionOf = (contentEncoding: string) => {
    const header = { contentType: "text/plain", contentEncoding, metadata: {} }
    return DescribePreview(ref, {
      key,
      size: 25,
      etag: 'W/"same"',
      modifiedEpoch: 1_000,
      storageClass: Option.none(),
      header
    }).version
  }
  expect(versionOf("br,aws-chunked")).not.toBe(versionOf("gzip"))
  expect(versionOf("gzip,aws-chunked")).toBe(versionOf("GZIP"))
})
