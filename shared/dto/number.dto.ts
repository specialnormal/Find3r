import { Schema } from "effect"

/** A size, count or offset. Safe integers cover every S3 size exactly. */
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
