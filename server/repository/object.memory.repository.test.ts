import { Effect, Layer, Redacted } from "effect"

import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { S3Memory } from "../adapter/s3.memory.adapter"
import { ObjectMemoryLayer } from "./object.memory.repository"
import { ObjectSuite } from "./object.suite.repository"

const endpoint = "https://one.test"
const bucket = BucketName.make("photo")

ObjectSuite("memory", {
  layer: Layer.effectDiscard(Effect.flatMap(S3Memory, (memory) => memory.seed(endpoint, bucket, []))).pipe(
    Layer.provideMerge(ObjectMemoryLayer)
  ),
  connection: {
    remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
    provider: Provider.CUSTOM,
    endpoint,
    region: "us-east-1",
    addressing: Addressing.PATH,
    credential: { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
  },
  bucket
})
