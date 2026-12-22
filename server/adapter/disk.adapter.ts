import { Context } from "effect"

import type { DiskAccess } from "../entity/disk.entity"

/** The local file system. `disk.bun.adapter.ts` implements it for the Mac helper. */
export class Disk extends Context.Service<Disk, DiskAccess>()("find3r/Disk") {}
