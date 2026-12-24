import { Option, Schema } from "effect"

import { UpdateNothing, UpdateRecord } from "../entity/update.entity"

export const UpdateText = Schema.fromJsonString(UpdateRecord, { space: 2 })

/** A text that cannot be read holds no consent. */
export const TextToUpdate = (text: string) =>
  Option.getOrElse(Schema.decodeOption(UpdateText)(text), () => UpdateNothing)
