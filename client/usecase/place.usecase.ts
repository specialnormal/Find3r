import { Schema } from "effect"

import { HistoryLimit } from "@/client/config/finder.config"
import { DisplayName, FolderPrefix, ParentPrefix } from "@/shared/dto/key.dto"
import { Location, type Row } from "@/shared/dto/object.dto"

/** Where the window has been. `index` points at where it is. */
export const History = Schema.Struct({ entry: Schema.Array(Location), index: Schema.Int })
export interface History extends Schema.Schema.Type<typeof History> {}

export const EmptyHistory: History = { entry: [], index: -1 }

export const SamePlace = (left: Location, right: Location) =>
  left.remoteId === right.remoteId && left.bucket === right.bucket && left.prefix === right.prefix

export const CurrentPlace = ({ entry, index }: History): Location | undefined => entry[index]

/** Goes somewhere new and forgets the way forward, like Finder. Staying put adds nothing. */
export const Visit = (history: History, place: Location): History => {
  const current = CurrentPlace(history)
  if (current && SamePlace(current, place)) return history
  const entry = [...history.entry.slice(0, history.index + 1), place].slice(-HistoryLimit)
  return { entry, index: entry.length - 1 }
}

export const CanGo = ({ entry, index }: History, by: -1 | 1) => entry[index + by] !== undefined

export const Go = (history: History, by: -1 | 1): History =>
  CanGo(history, by) ? { ...history, index: history.index + by } : history

/** Forgets a removed remote, so Back cannot lead into it. */
export const Forget = (history: History, remoteId: string): History => {
  const current = CurrentPlace(history)
  const entry = history.entry.filter((place) => place.remoteId !== remoteId)
  const index = current && current.remoteId !== remoteId ? entry.indexOf(current) : -1
  return { entry, index: index < 0 ? entry.length - 1 : index }
}

/** The folder a row stands for. */
export const Inside = (place: Location, row: Row): Location => ({ ...place, prefix: FolderPrefix.make(row.key) })

export const Above = (place: Location): Location | undefined =>
  place.prefix === "" ? undefined : { ...place, prefix: ParentPrefix(place.prefix) }

/** Every folder from the bucket's root down to this one, for the path bar and the columns. */
export const Trail = (place: Location): ReadonlyArray<Location> => {
  const trail = [place]
  for (let above = Above(place); above; above = Above(above)) trail.unshift(above)
  return trail
}

/** The bucket's name at its root, otherwise the folder's. */
export const PlaceName = ({ bucket, prefix }: Location) => (prefix === "" ? bucket : DisplayName(prefix))
