import { Schema } from "effect"

import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, ViewMode } from "@/shared/config/look.config"

import { Location } from "./object.dto"
import { RemoteId } from "./remote.dto"

/** One look for every folder. Filters and selections are never part of it. */
export const Look = Schema.Struct({
  view: Schema.Enum(ViewMode),
  field: Schema.Enum(SortField),
  order: Schema.Enum(SortOrder),
  group: Schema.Enum(GroupField),
  iconSize: Schema.Enum(IconSize),
  itemInfo: Schema.Boolean,
  detail: Schema.Boolean
})
export interface Look extends Schema.Schema.Type<typeof Look> {}

export const DeskPlace = Schema.TaggedUnion({
  /** The remote's list of buckets. */
  Remote: { remoteId: RemoteId },
  Folder: { location: Location }
})
export type DeskPlace = typeof DeskPlace.Type

/** What a window should bring back when it opens again. It names no secret. */
export const Desk = Schema.Struct({ place: Schema.NullOr(DeskPlace), look: Look })
export interface Desk extends Schema.Schema.Type<typeof Desk> {}
