import { Context, Effect, Layer, Option, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"

import { ViewMode } from "@/client/config/finder.config"
import { SortField, SortOrder } from "@/shared/config/listing.config"
import { Location } from "@/shared/dto/object.dto"

/** What a reload should bring back. It names no secret. */
export const Desk = Schema.Struct({
  place: Schema.NullOr(Location),
  mode: Schema.Enum(ViewMode),
  field: Schema.Enum(SortField),
  order: Schema.Enum(SortOrder)
})
export interface Desk extends Schema.Schema.Type<typeof Desk> {}

export interface PlaceRepositoryInterface {
  /** None on the first visit, and also when storage is off or holds something this version cannot read. */
  readonly recall: Effect.Effect<Option.Option<Desk>>
  readonly remember: (desk: Desk) => Effect.Effect<void>
}

export class PlaceRepository extends Context.Service<PlaceRepository, PlaceRepositoryInterface>()(
  "find3r/PlaceRepository"
) {}

const name = "find3r.desk"

export const PlaceRepositoryLayer = Layer.effect(
  PlaceRepository,
  Effect.map(KeyValueStore.KeyValueStore, (raw) => {
    const store = KeyValueStore.toSchemaStore(raw, Desk)
    return {
      recall: Effect.orElseSucceed(store.get(name), () => Option.none()),
      remember: (desk) => Effect.ignore(store.set(name, desk))
    }
  })
)
