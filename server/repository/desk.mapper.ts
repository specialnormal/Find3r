import { Option, Schema } from "effect"

import { LookDefault } from "@/shared/config/look.config"
import { Desk, DeskPlace, Look } from "@/shared/dto/desk.dto"

/** A document of any version. Each part is read on its own, so one unknown value costs only itself. */
const Part = Schema.Record(Schema.String, Schema.Unknown)
const Document = Schema.fromJsonString(Part)
export const DeskText = Schema.fromJsonString(Desk, { space: 2 })

const look = Look.fields

/** None when the text is no document at all. */
export const TextToDesk = (text: string): Option.Option<Desk> =>
  Option.map(Schema.decodeOption(Document)(text), (document) => {
    const part = Option.getOrElse(Schema.decodeUnknownOption(Part)(document["look"]), () => ({}))
    const read = <A>(schema: Schema.Decoder<A>, name: keyof typeof look, missing: A) =>
      Option.getOrElse(Schema.decodeUnknownOption(schema)(Reflect.get(part, name)), () => missing)
    return {
      place: Option.getOrNull(Schema.decodeUnknownOption(DeskPlace)(document["place"])),
      look: {
        view: read(look.view, "view", LookDefault.view),
        field: read(look.field, "field", LookDefault.field),
        order: read(look.order, "order", LookDefault.order),
        group: read(look.group, "group", LookDefault.group),
        iconSize: read(look.iconSize, "iconSize", LookDefault.iconSize),
        itemInfo: read(look.itemInfo, "itemInfo", LookDefault.itemInfo),
        detail: read(look.detail, "detail", LookDefault.detail)
      }
    }
  })
