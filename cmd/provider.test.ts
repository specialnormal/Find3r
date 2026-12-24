import { expect, it } from "@effect/vitest"

import provider from "@/app/parity/provider.json"
import { TidyForm } from "@/client/usecase/address.usecase"
import { Provider } from "@/shared/config/remote.config"

it.each(provider.vector)("understands what was pasted: $name", ({ from, saved, to }) => {
  const kind = Object.values(Provider).find((one) => one === from.provider) ?? expect.fail(from.provider)
  expect(TidyForm({ ...from, provider: kind }, saved)).toEqual({ ...from, ...to })
})
