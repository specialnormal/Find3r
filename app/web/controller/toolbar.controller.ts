import { Effect, Schema, Stream } from "effect"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

import { SearchScope, ViewMode } from "@/client/config/finder.config"
import { Action } from "@/client/config/keyboard.config"
import { ProductName } from "@/client/config/transfer.config"
import { CanDo, HintOf } from "@/client/usecase/action.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { PlaceName } from "@/client/usecase/place.usecase"
import { ActivePlace, FinderMessage, IsSearching } from "@/client/usecase/state.usecase"
import { BusyCount } from "@/client/usecase/status.usecase"

import { Glyph, GlyphIcon } from "./icon.controller"

const Asked = UiSchema.TaggedEnum({ ToggledSidebar: {} })

/** Puts the caret in the search field each time the number grows. */
const SeekFocus = Mount.make("SeekFocus", { args: { seek: Schema.Int } }, (field: HTMLInputElement, start, changes) => {
  let seen = start.seek
  return Stream.runForEach(changes, ({ seek }) =>
    Effect.sync(() => {
      if (seek === seen) return
      seen = seek
      field.focus()
      field.select()
    })
  ).pipe(Effect.as(Component.noop))
})

const mode = [
  { action: Action.VIEW_ICON, mode: ViewMode.ICON, label: "Icons", glyph: Glyph.ICON },
  { action: Action.VIEW_LIST, mode: ViewMode.LIST, label: "List", glyph: Glyph.LIST },
  { action: Action.VIEW_COLUMN, mode: ViewMode.COLUMN, label: "Columns", glyph: Glyph.COLUMN }
] as const

export const Toolbar = Html.component({
  name: "Toolbar",
  props: Schema.Struct({ sidebar: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Union([Finder.receives, Asked]),
  events: Asked,
  reads: { finder: Finder }
}).make({
  init: () => null,
  update: ($, message) => (message._tag === "ToggledSidebar" ? $.emit(message) : $.send(Finder, message)),
  view: (h) => {
    const { finder } = h.reads
    const place = ActivePlace(finder)
    const busy = BusyCount(finder)
    const act = (action: Action, label: string, glyph: Glyph) => {
      const hint = HintOf(action)
      return h.button
        .class("tool")
        .attrs({ type: "button", "aria-label": label, title: hint === "" ? label : `${label} (${hint})` })
        .disabled(!CanDo(finder, action))
        .on("click", FinderMessage.Acted({ action }))
        .children(GlyphIcon(h, glyph))
    }
    const scope = (value: SearchScope, label: string) =>
      h.button
        .class("segment-item", finder.search.scope === value && "on")
        .attrs({ type: "button", "aria-pressed": finder.search.scope === value ? "true" : "false" })
        .on("click", FinderMessage.ChangedScope({ scope: value }))
        .children(label)

    return h.header.class("toolbar").children(
      h.div.class("tool-row").children(
        h.button
          .class("tool", "sidebar-toggle")
          .attrs({
            type: "button",
            "aria-label": "Sidebar",
            title: "Show or hide the sidebar",
            "aria-pressed": h.props.sidebar ? "true" : "false"
          })
          .on("click", Asked.ToggledSidebar())
          .children(GlyphIcon(h, Glyph.SIDEBAR)),
        h.div
          .class("tool-group")
          .children(act(Action.BACK, "Back", Glyph.BACK), act(Action.FORWARD, "Forward", Glyph.FORWARD)),
        h.h1
          .class("title", "cut")
          .attrs({ title: place ? PlaceName(place) : ProductName })
          .children(place ? (IsSearching(finder) ? `Search in “${PlaceName(place)}”` : PlaceName(place)) : ProductName),
        h.div
          .class("segment", "mode")
          .attrs({ role: "group", "aria-label": "View" })
          .children(
            mode.map((one) =>
              h.button
                .key(one.mode)
                .class("segment-item", finder.mode === one.mode && "on")
                .attrs({
                  type: "button",
                  "aria-label": one.label,
                  title: `${one.label} (${HintOf(one.action)})`,
                  "aria-pressed": finder.mode === one.mode ? "true" : "false"
                })
                .on("click", FinderMessage.Acted({ action: one.action }))
                .children(GlyphIcon(h, one.glyph))
            )
          ),
        h.div
          .class("tool-group", "edit")
          .children(
            act(Action.NEW_FOLDER, "New Folder", Glyph.FOLDER_ADD),
            act(Action.UPLOAD, "Upload Files", Glyph.UPLOAD),
            act(Action.DOWNLOAD, "Download", Glyph.DOWNLOAD),
            act(Action.INFO, "Get Info", Glyph.INFO),
            act(Action.DELETE, "Delete", Glyph.TRASH)
          ),
        h.button
          .class("tool", busy > 0 && "busy")
          .attrs({
            type: "button",
            "aria-label": busy > 0 ? `Activity, ${busy} running` : "Activity",
            title: "Activity",
            "aria-expanded": finder.panel ? "true" : "false"
          })
          .on("click", FinderMessage.ToggledPanel({ open: !finder.panel }))
          .children(GlyphIcon(h, Glyph.ACTIVITY), busy > 0 && h.span.class("badge").children(String(busy))),
        h.div.class("search").children(
          GlyphIcon(h, Glyph.SEARCH),
          h.input
            .class("search-field")
            .attrs({
              type: "search",
              placeholder: "Search",
              "aria-label": "Search this folder",
              autocomplete: "off",
              spellcheck: "false"
            })
            .value(finder.search.text)
            .disabled(!place)
            .on("input", ({ value }) => FinderMessage.ChangedSearch({ text: value }))
            .on("keydown", ({ composing, key }) =>
              key === "Escape" && !composing ? FinderMessage.ChangedSearch({ text: "" }) : undefined
            )
            .onMount(SeekFocus({ seek: finder.seek }))
        )
      ),
      finder.search.text !== "" &&
        h.div
          .class("scope")
          .attrs({ role: "group", "aria-label": "Search in" })
          .children(
            h.span.class("scope-label").children("Search:"),
            h.div
              .class("segment")
              .children(scope(SearchScope.FILTER, "Loaded items"), scope(SearchScope.PREFIX, "Names starting with")),
            h.span
              .class("scope-note", "cut")
              .children(
                finder.search.scope === SearchScope.FILTER
                  ? "Matches any part of a name in this folder."
                  : "Matches the start of the path, upper and lower case apart, in subfolders too."
              )
          )
    )
  }
})
