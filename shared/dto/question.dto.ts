import { Schema } from "effect"

import { ObjectVersion } from "./object.dto"

/**
 * Names one question to the user. It is new whenever the question is, also when the same file is asked about again.
 * An answer names the question it was given to, so a late or repeated one never counts for another.
 */
export const QuestionId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("QuestionId"))
export type QuestionId = typeof QuestionId.Type

/** May this version be replaced by an upload? Say yes with its id as `replace` in a new `UploadStart`. */
export const ReplaceQuestion = Schema.Struct({ questionId: QuestionId, version: ObjectVersion })
export interface ReplaceQuestion extends Schema.Schema.Type<typeof ReplaceQuestion> {}
