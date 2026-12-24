import { expect, it } from "@effect/vitest"

import { Provider } from "@/shared/config/remote.config"

import { EndpointOf, TidyForm } from "./address.usecase"

it("knows an address by its region only where one follows from the other", () => {
  expect(EndpointOf(Provider.WASABI, " eu-central-1 ")).toBe("https://s3.eu-central-1.wasabisys.com")
  expect(EndpointOf(Provider.CLOUDFLARE_R2, "auto")).toBe("")
})

it("leaves an address alone that is saved already", () => {
  const form = { name: "NAS", region: "us-east-1", bucket: "" }
  const nas = { ...form, provider: Provider.MINIO, endpoint: "https://nas.local/" }
  expect(TidyForm(nas, nas.endpoint).endpoint).toBe(nas.endpoint)
  expect(TidyForm(nas).endpoint).toBe("https://nas.local")
  const cloud = { ...form, provider: Provider.CLOUDFLARE_R2, endpoint: "https://a.r2.cloudflarestorage.com/photo" }
  expect(TidyForm(cloud, cloud.endpoint)).toEqual(cloud)
})
