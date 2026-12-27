import { Platform } from "./feature.config"
import type { ValueOf } from "./value.config"

/** Pages of this repository. They can be corrected at any time, and what is installed keeps their addresses for good. */
export const SupportFile = { HELP: "SUPPORT.md", BUY: "BUY.md" } as const
export type SupportFile = ValueOf<typeof SupportFile>

const page = "https://github.com/specialnormal/Find3r/blob/main"

/** Never an address that an answer brought, and never one of a shop: shops close and an installed copy stays. */
export const SupportUrl = {
  HELP: `${page}/${SupportFile.HELP}`,
  BUY: `${page}/${SupportFile.BUY}`
} as const

export const SupportText = { HELP: "Get Help", BUY: "Buy Find3r" } as const

export type Sale = Readonly<Record<typeof Platform.MAC | typeof Platform.WINDOWS, boolean>>

/** Where Find3r is for sale. Write `BUY.md` before turning one on. */
export const SupportSale: Sale = { [Platform.MAC]: false, [Platform.WINDOWS]: false }
