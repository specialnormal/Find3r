import { Context, Effect, Layer, Option, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"

import { StoreName } from "@/client/config/finder.config"
import { Location } from "@/shared/dto/object.dto"

/** Version 0.1 kept the view and the sort beside the place. What is read here leaves them out. */
const Desk = Schema.Struct({ place: Schema.NullOr(Location) })

/** The open folder. Each window has its own, and forgets it when it closes. */
export interface PlaceRepositoryInterface {
  /** None on the first visit, and also when storage is off or holds something this version cannot read. */
  readonly recall: Effect.Effect<Option.Option<Location>>
  readonly remember: (place: Location | null) => Effect.Effect<void>
}

export class PlaceRepository extends Context.Service<PlaceRepository, PlaceRepositoryInterface>()(
  "find3r/PlaceRepository"
) {}

export const PlaceRepositoryLayer = Layer.effect(
  PlaceRepository,
  Effect.map(KeyValueStore.KeyValueStore, (raw) => {
    const store = KeyValueStore.toSchemaStore(raw, Desk)
    return {
      recall: store.get(StoreName.DESK).pipe(
        Effect.map(Option.flatMap(({ place }) => Option.fromNullishOr(place))),
        Effect.orElseSucceed(() => Option.none())
      ),
      remember: (place) => Effect.ignore(store.set(StoreName.DESK, { place }))
    }
  })
)
