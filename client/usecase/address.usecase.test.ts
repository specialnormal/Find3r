import { expect, it } from "@effect/vitest"

import { Provider } from "@/shared/config/remote.config"

import { EndpointOf } from "./address.usecase"

it("knows an address by its region only where one follows from the other", () => {
  expect(EndpointOf(Provider.WASABI, " eu-central-1 ")).toBe("https://s3.eu-central-1.wasabisys.com")
  expect(EndpointOf(Provider.CLOUDFLARE_R2, "auto")).toBe("")
})
