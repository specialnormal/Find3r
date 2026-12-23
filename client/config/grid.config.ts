import { IconSize } from "@/shared/config/look.config"

/** Sizes in pixels. The views hand them to the elements, so the stylesheet repeats none of them. */
export const LineSize = {
  /** A row of the list, and also the header of a group there and in a column. */
  ROW: 24,
  /** The header of a group between icons. */
  HEAD: 30,
  /** The line of facts under an icon. */
  FACT: 15,
  /** One item of the gallery's strip, across. */
  STRIP: 84
} as const

/** Room around the icons, on each side. */
export const IconMargin = 12

export const IconBox = {
  [IconSize.SMALL]: { width: 92, height: 88, art: 40 },
  [IconSize.MEDIUM]: { width: 116, height: 120, art: 62 },
  [IconSize.LARGE]: { width: 164, height: 176, art: 116 }
} as const satisfies Record<IconSize, { readonly width: number; readonly height: number; readonly art: number }>
