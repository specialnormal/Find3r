import type { Html } from "effect/ui/html"

import { IconKind } from "@/client/usecase/preview.usecase"

/** Line drawings for buttons and the sidebar, on a 16 by 16 grid. */
export const Glyph = {
  BACK: "M10 3 5 8l5 5",
  FORWARD: "m6 3 5 5-5 5",
  UP: "M8 13V3.5M3.5 8 8 3.5 12.5 8",
  ICON: "M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z",
  LIST: "M2.5 3.5h.01M5.5 3.5h8M2.5 8h.01M5.5 8h8M2.5 12.5h.01M5.5 12.5h8",
  COLUMN: "M2 3h12v10H2zM6 3v10M10 3v10",
  GALLERY: "M2 3h12v6.5H2zM2.5 12.5h2M7 12.5h2M11.5 12.5h2",
  GROUP: "M2.5 3h11M2.5 5.8h3v2.4h-3zM8 5.8h3v2.4H8zM2.5 10.5h11M2.5 13.2h3M8 13.2h3",
  SORT: "M5 13V3.5M2.5 6 5 3.5 7.5 6M11 3v9.5M8.5 10l2.5 2.5 2.5-2.5",
  CHECK: "m3.5 8.5 3 3 6-7",
  SEARCH: "M11 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M10 10l3.5 3.5",
  UPLOAD: "M8 10.5v-8M4.8 5.5 8 2.3l3.2 3.2M2.5 10v2.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V10",
  DOWNLOAD: "M8 2.5v8M4.8 7.4 8 10.6l3.2-3.2M2.5 10v2.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V10",
  FOLDER_ADD: "M2 5V4a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM8 7v4M6 9h4",
  TRASH:
    "M3 4.5h10M6.5 4.5v-1a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v1M4.2 4.5l.6 8a1 1 0 0 0 1 1h4.4a1 1 0 0 0 1-1l.6-8M6.8 7v4M9.2 7v4",
  INFO: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0M8 7.4v3.4M8 5.2v.01",
  ACTIVITY: "M3 6h9L9.5 3.5M13 10H4l2.5 2.5",
  SIDEBAR: "M2 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM6 3v10",
  BUCKET:
    "M2.7 4.2C2.7 3.1 5 2.4 8 2.4s5.3.7 5.3 1.8S11 6 8 6s-5.3-.7-5.3-1.8M2.7 4.2l1.2 8c.1.8 1.8 1.4 4.1 1.4s4-.6 4.1-1.4l1.2-8",
  SERVER: "M3 3h10v4H3zM3 9h10v4H3zM5.2 5h.01M5.2 11h.01",
  CHEVRON: "m6 4 4 4-4 4",
  PLUS: "M8 3.5v9M3.5 8h9",
  CLOSE: "m4.5 4.5 7 7M11.5 4.5l-7 7",
  WARNING: "M8 2.6 14 13H2zM8 6.6v3M8 11.3v.01",
  EDIT: "m10.5 3.2 2.3 2.3-7 7-3 .7.7-3z",
  SETTING:
    "M2.5 5h6.2M12.3 5h1.2M2.5 11h1.2M7.3 11h6.2M12.3 5a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0M7.3 11a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0",
  LOGOUT: "M9.5 3H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h5.5M7 8h6.5M11 5.5 13.5 8 11 10.5"
} as const
export type Glyph = (typeof Glyph)[keyof typeof Glyph]

export const GlyphIcon = <M>(h: Html.H<M>, path: Glyph) =>
  h.svg
    .class("glyph")
    .attrs({ viewBox: "0 0 16 16", "aria-hidden": "true" })
    .children(h.path.attrs({ d: path }))

const mark = {
  [IconKind.IMAGE]: { tint: "#3aa76d", path: "M9 24l4.6-6 3.4 4 2.3-2.6L23 24zM12.2 14.5a1.6 1.6 0 1 0 0 .01" },
  [IconKind.VIDEO]: { tint: "#8b5cf6", path: "M13 14.5v8l7-4z" },
  [IconKind.AUDIO]: {
    tint: "#ec4899",
    path: "M20 13v7.4a2.1 2.1 0 1 1-1.4-2V15l-5 1v6a2.1 2.1 0 1 1-1.4-2v-5.6z"
  },
  [IconKind.PDF]: { tint: "#e5484d", path: "M9 15h14v1.6H9zM9 18.4h14V20H9zM9 21.8h9v1.6H9z" },
  [IconKind.TEXT]: { tint: "#8e8e93", path: "M9 13h14v1.4H9zM9 16h14v1.4H9zM9 19h14v1.4H9zM9 22h9v1.4H9z" },
  [IconKind.CODE]: {
    tint: "#0a84ff",
    path: "m13.2 14.2 1.1 1.1-3.2 3.2 3.2 3.2-1.1 1.1-4.3-4.3zM18.8 14.2l4.3 4.3-4.3 4.3-1.1-1.1 3.2-3.2-3.2-3.2z"
  },
  [IconKind.ARCHIVE]: {
    tint: "#b7791f",
    path: "M15 4h2v2h-2zM17 6h2v2h-2zM15 8h2v2h-2zM17 10h2v2h-2zM15 12h2v2h-2zM14.5 15.5h5V21h-5zM16 17v2h2v-2z"
  },
  [IconKind.FILE]: { tint: "#8e8e93", path: "" }
} as const satisfies Record<Exclude<IconKind, "folder">, { readonly tint: string; readonly path: string }>

/** The picture of a row, in Finder's shapes: a blue folder, or a sheet of paper with a mark for its type. */
export const KindIcon = <M>(h: Html.H<M>, kind: IconKind) => {
  const frame = h.svg.class("picture").attrs({ viewBox: "0 0 32 32", "aria-hidden": "true" })
  if (kind === IconKind.FOLDER) {
    return frame.children(
      h.path.attrs({
        fill: "#3f9fe0",
        d: "M3 8.6A2.6 2.6 0 0 1 5.6 6h6.1c.7 0 1.3.3 1.8.8l1.4 1.5h11.5A2.6 2.6 0 0 1 29 10.9v3H3z"
      }),
      h.path.attrs({
        fill: "#6bbcf2",
        d: "M3 13.1c0-.9.7-1.6 1.6-1.6h22.8c.9 0 1.6.7 1.6 1.6v10.6a2.3 2.3 0 0 1-2.3 2.3H5.3A2.3 2.3 0 0 1 3 23.7z"
      }),
      h.path.attrs({
        fill: "#ffffff",
        "fill-opacity": "0.35",
        d: "M4.6 11.5h22.8c.9 0 1.6.7 1.6 1.6v.6c0-.9-.7-1.5-1.6-1.5H4.6c-.9 0-1.6.6-1.6 1.5v-.6c0-.9.7-1.6 1.6-1.6z"
      })
    )
  }
  const { path, tint } = mark[kind]
  return frame.children(
    h.path.attrs({
      fill: "#ffffff",
      stroke: "#000000",
      "stroke-opacity": "0.22",
      "stroke-width": "0.8",
      d: "M8 2.6h11.6L26 9v18.6c0 1-.8 1.8-1.8 1.8H7.8c-1 0-1.8-.8-1.8-1.8V4.4c0-1 .8-1.8 2-1.8z"
    }),
    h.path.attrs({ fill: "#d9dce1", d: "M19.6 2.6 26 9h-4.8c-.9 0-1.6-.7-1.6-1.6z" }),
    path !== "" && h.path.attrs({ fill: tint, "fill-rule": "evenodd", d: path })
  )
}
