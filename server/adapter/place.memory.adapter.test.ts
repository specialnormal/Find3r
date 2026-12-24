import { Effect } from "effect"

import { PlaceMemoryFrom } from "./place.memory.adapter"
import { PlaceSuite } from "./place.suite.adapter"

PlaceSuite(
  "memory",
  PlaceMemoryFrom(new Map()),
  Effect.sync(() => `/${crypto.randomUUID()}`)
)
