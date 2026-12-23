import { Context, Effect, Layer, Option, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"

import { StoreName } from "@/client/config/finder.config"
import { LookDefault } from "@/shared/config/look.config"
import { Look } from "@/shared/dto/desk.dto"

/** The look of every folder. All windows of this browser share it, and it outlives them. */
export interface LookRepositoryInterface {
  /** Each part on its own: one that is missing, or that this version does not know, is at its default. */
  readonly recall: Effect.Effect<Look>
  readonly remember: (look: Look) => Effect.Effect<void>
}

export class LookRepository extends Context.Service<LookRepository, LookRepositoryInterface>()(
  "find3r/LookRepository"
) {}

const Part = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const LookText = Schema.fromJsonString(Look)
const { fields } = Look

const readLook = (text: string | undefined): Look => {
  const part = Option.getOrElse(Schema.decodeUnknownOption(Part)(text), () => ({}))
  const read = <A>(schema: Schema.Decoder<A>, name: keyof typeof fields, missing: A) =>
    Option.getOrElse(Schema.decodeUnknownOption(schema)(Reflect.get(part, name)), () => missing)
  return {
    view: read(fields.view, "view", LookDefault.view),
    field: read(fields.field, "field", LookDefault.field),
    order: read(fields.order, "order", LookDefault.order),
    group: read(fields.group, "group", LookDefault.group),
    iconSize: read(fields.iconSize, "iconSize", LookDefault.iconSize),
    itemInfo: read(fields.itemInfo, "itemInfo", LookDefault.itemInfo),
    detail: read(fields.detail, "detail", LookDefault.detail)
  }
}

export const LookRepositoryLayer = Layer.effect(
  LookRepository,
  Effect.map(KeyValueStore.KeyValueStore, (store) => ({
    recall: Effect.map(
      Effect.orElseSucceed(store.get(StoreName.LOOK), () => undefined),
      readLook
    ),
    remember: (look) =>
      Effect.ignore(Effect.flatMap(Schema.encodeEffect(LookText)(look), (text) => store.set(StoreName.LOOK, text)))
  }))
)
