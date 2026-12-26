import { Effect, Schema } from "effect"
import { Mount } from "effect/ui"
import { Html } from "effect/ui/html"

import { Finder } from "@/client/usecase/finder.usecase"
import {
  AvailableText,
  CacheText,
  MayReport,
  Offer,
  OfferOf,
  ReportText,
  UpdateText,
  VersionText
} from "@/client/usecase/setting.usecase"
import { FinderMessage } from "@/client/usecase/state.usecase"
import { ReportState } from "@/shared/config/report.config"
import { SettingPlaceText, SettingText } from "@/shared/config/setting.config"
import { ReleaseUrl, UpdateState } from "@/shared/config/update.config"

type H = Html.H<typeof Finder.receives.Type>

const button = (h: H, label: string, enabled: boolean, message: typeof Finder.receives.Type) =>
  h.button.class("button").attrs({ type: "button" }).disabled(!enabled).on("click", message).children(label)

/** The address is written here and is never one that an answer brought. */
const download = (h: H, look: "button" | "link") =>
  h.a
    .class(look)
    .attrs({ href: ReleaseUrl.LATEST, target: "_blank", rel: "noopener noreferrer" })
    .children(SettingText.DOWNLOAD)

const notice = `${SettingText.NOTICE} ${SettingText.PROMISE}`
const promise = `${SettingText.PROMISE} ${SettingPlaceText.SENT.web}`

/** The server notes nothing until the notice was on somebody's screen. A long list of buckets may push it out of sight. */
export const TellShown = Mount.make("TellShown", {}, (node: HTMLElement) =>
  Effect.callback<void>((resume) => {
    const observer = new IntersectionObserver(
      (entry) => {
        if (!entry.some(({ isIntersecting }) => isIntersecting)) return
        observer.disconnect()
        resume(Effect.void)
      },
      { threshold: 0.9 }
    )
    observer.observe(node)
    return Effect.sync(() => observer.disconnect())
  })
)

/** At the foot of the sidebar: that reports are sent, whether to look for new versions, and later the one found. */
export const SideOffer = Html.component({
  name: "SideOffer",
  model: Schema.Null,
  message: Finder.receives,
  reads: { finder: Finder }
}).make({
  init: () => null,
  update: ($, message) => $.send(Finder, message),
  view: (h) => {
    const { remote, setting, sheet } = h.reads.finder
    const offer = OfferOf(setting, (remote?.length ?? 0) > 0)
    if (offer === null) return h.div.children()
    if (offer === Offer.REPORT) {
      const card = h.div.class("side-offer").attrs({ role: "group", "aria-label": SettingText.REPORT })
      // Nobody can read or answer it behind a dialog. Another key, so that it is looked at anew once that closes.
      const seen =
        sheet === null
          ? card.key(offer).onMount(TellShown().pipe(Mount.map(() => FinderMessage.SawReport())))
          : card.key("covered")
      return seen.children(
        h.p(notice),
        setting.reportProblem !== null && h.p.class("problem").attrs({ role: "alert" }).children(setting.reportProblem),
        button(h, SettingText.AGREE, true, FinderMessage.ChoseReport({ enabled: true })),
        button(h, SettingText.DECLINE, true, FinderMessage.ChoseReport({ enabled: false }))
      )
    }
    if (offer === Offer.AVAILABLE) {
      return h.div
        .class("side-offer")
        .attrs({ role: "status" })
        .children(h.p(AvailableText(setting.update?.latest ?? "")), download(h, "link"))
    }
    return h.div
      .class("side-offer")
      .attrs({ role: "group", "aria-label": SettingText.UPDATE })
      .children(
        h.p(`${SettingText.ASK} ${SettingPlaceText.PRIVACY.web}`),
        setting.updateProblem !== null && h.p.class("problem").attrs({ role: "alert" }).children(setting.updateProblem),
        button(h, SettingText.YES, true, FinderMessage.ChoseUpdate({ automatic: true })),
        button(h, SettingText.NO, true, FinderMessage.ChoseUpdate({ automatic: false }))
      )
  }
})

/** Settings, which also tell the version. */
export const SettingBody = Html.component({
  name: "SettingBody",
  model: Schema.Null,
  message: Finder.receives,
  reads: { finder: Finder }
}).make({
  init: () => null,
  update: ($, message) => $.send(Finder, message),
  view: (h) => {
    const { setting, status } = h.reads.finder
    const { cache, checking, clearing, report, update } = setting
    const mayReport = MayReport(setting)
    const said = UpdateText(setting)
    const kept = CacheText(setting)
    const line = (text: string | null, isProblem: boolean) =>
      h.p
        .class("setting-line", isProblem && "problem")
        .attrs({ role: "status" })
        .children(text ?? "")
    return h.div.class("setting").children(
      status !== null && h.p.class("form-note").children(VersionText(status.version)),
      h.section.attrs({ "aria-label": SettingText.UPDATE }).children(
        h.h3(SettingText.UPDATE),
        update?.enabled !== false && [
          h.label
            .key("daily")
            .class("check")
            .children(
              h.input
                .attrs({ type: "checkbox" })
                .disabled(update === null)
                .checked(update?.automatic === true)
                .on("change", ({ checked }) => FinderMessage.ChoseUpdate({ automatic: checked })),
              SettingText.DAILY
            ),
          h.p.key("privacy").class("form-note").children(SettingPlaceText.PRIVACY.web)
        ],
        h.div
          .class("setting-act")
          .children(
            update?.enabled !== false &&
              button(
                h,
                checking ? SettingText.CHECKING : SettingText.CHECK,
                update !== null && !checking,
                FinderMessage.AskedUpdate({ due: false })
              ),
            line(checking ? null : said, setting.updateProblem !== null),
            update?.state === UpdateState.AVAILABLE && download(h, "link")
          )
      ),
      h.section.attrs({ "aria-label": SettingText.REPORT }).children(
        h.h3(SettingText.REPORT),
        mayReport && [
          h.label
            .key("send")
            .class("check")
            .children(
              h.input
                .attrs({ type: "checkbox" })
                .disabled(report === null)
                .checked(report?.state === ReportState.ON)
                .on("change", ({ checked }) => FinderMessage.ChoseReport({ enabled: checked })),
              SettingText.SEND
            ),
          h.p.key("promise").class("form-note").children(promise)
        ],
        line(ReportText(setting), setting.reportProblem !== null)
      ),
      h.section
        .attrs({ "aria-label": SettingText.CACHE })
        .children(
          h.h3(SettingText.CACHE),
          h.p.class("form-note").children(SettingPlaceText.KEPT.web),
          h.div
            .class("setting-act")
            .children(
              button(
                h,
                clearing ? SettingText.CLEARING : SettingText.CLEAR,
                cache !== null && cache.size !== null && !clearing,
                FinderMessage.AskedClear()
              ),
              line(clearing ? null : kept, setting.cacheProblem !== null)
            )
        )
    )
  }
})
