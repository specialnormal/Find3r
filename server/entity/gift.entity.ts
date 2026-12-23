import type { Option } from "effect"

import type { DiskFile, DiskVersion } from "./disk.entity"

/** A file that another app was given. */
export interface Gift {
  readonly id: string
  /** Its own folder, so that it keeps its name. */
  readonly directory: string
  /** How it was when it was given. */
  readonly written: DiskVersion
}

/** What was written, to be compared with what is there later. */
export interface GiftNote extends DiskVersion {
  readonly name: string
  /** Tells contents apart. */
  readonly digest: string
}

export interface GiftState {
  /** None when nothing sure is known about what was written. */
  readonly note: Option.Option<GiftNote>
  /** What is in its folder now, whoever put it there. `name` is without a path. */
  readonly file: ReadonlyArray<DiskFile>
}
