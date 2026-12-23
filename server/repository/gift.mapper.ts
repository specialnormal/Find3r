import { Schema } from "effect"

import type { GiftNote } from "../entity/gift.entity"

/** `DATA_DIR/open/<id>.json`. A new version of this shape needs a new number and a decoder for the old one. */
const Document = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    name: Schema.String,
    size: Schema.Finite,
    modifiedEpoch: Schema.Finite,
    digest: Schema.String
  })
)

export const EncodeGift = (note: GiftNote) => Schema.encodeEffect(Document)({ version: 1, ...note })
/** None for a note that is torn or of another version. */
export const DecodeGift = Schema.decodeOption(Document)
