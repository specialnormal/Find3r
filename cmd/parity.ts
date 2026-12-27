import { join } from "node:path"

import { Equal, Result, Schema } from "effect"

import { Feature, FeatureGap, Platform } from "@/shared/config/feature.config"
import { JobAction, JobState } from "@/shared/config/job.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, ViewMode } from "@/shared/config/look.config"
import { PreviewKind } from "@/shared/config/preview.config"
import { ConflictChoice } from "@/shared/config/transfer.config"
import type { ValueOf } from "@/shared/config/value.config"
import { Desk } from "@/shared/dto/desk.dto"
import { Job } from "@/shared/dto/job.dto"
import { BucketName, ObjectKey } from "@/shared/dto/key.dto"
import { ListingGroup, ListingTarget } from "@/shared/dto/listing.dto"
import { Row } from "@/shared/dto/object.dto"
import { Preview } from "@/shared/dto/preview.dto"
import { Remote } from "@/shared/dto/remote.dto"

/** `app/parity/README.md` explains the files, and what a player of them must do. */
export const ParityFolder = join(import.meta.dirname, "../app/parity")
export const ParityFile = {
  SCENARIO: "scenario.json",
  LISTING: "listing.json",
  SECTION: "section.json",
  PROVIDER: "provider.json",
  SETTING: "setting.json",
  REPORT: "report.json"
} as const
/** A player writes its report to the first path and repeats the second in it. */
export const ParityEnvironment = { REPORT: "FIND3R_PARITY_REPORT", RUN: "FIND3R_PARITY_RUN" } as const

const DesktopOf: Readonly<Record<string, Platform>> = { win32: Platform.WINDOWS, linux: Platform.LINUX }

/**
 * The apps that `check:parity` plays: the named one, or without a name the web app and the desktop app of this
 * `system`, as `process.platform` calls it. Undefined for anything else.
 */
export const PlayedBy = (argument: ReadonlyArray<string>, system: string): ReadonlyArray<Platform> | undefined => {
  if (argument.length === 0) return [Platform.WEB, DesktopOf[system] ?? Platform.MAC]
  const named = Object.values(Platform).filter((platform) => argument.length === 1 && platform === argument[0])
  return named.length === 1 ? named : undefined
}

// ---- What a person does

/** What a button, a menu item or a key asks for, whatever each app calls it. */
export const Command = {
  OPEN: "open",
  OPEN_APP: "open-app",
  PARENT: "parent",
  BACK: "back",
  FORWARD: "forward",
  RELOAD: "reload",
  /** Reads the buckets of a remote again. */
  RELOAD_BUCKET: "reload-bucket",
  /** Shows the buckets of a remote as a page. */
  OPEN_REMOTE: "open-remote",
  LOAD_MORE: "load-more",
  /** Tries the lost connection again. */
  RECONNECT: "reconnect",
  /** Asks again whether the selected rows are still there, after the app has given up. */
  CHECK_AGAIN: "check-again",
  SIDEBAR: "sidebar",
  VIEW_ICON: "view-icon",
  VIEW_LIST: "view-list",
  VIEW_COLUMN: "view-column",
  VIEW_GALLERY: "view-gallery",
  VIEW_OPTION: "view-option",
  /** Puts the keyboard in the filter field. */
  SEARCH: "search",
  /** Makes the filter field search the names that start with its text. */
  SEARCH_PREFIX: "search-prefix",
  SELECT_ALL: "select-all",
  NEW_FOLDER: "new-folder",
  RENAME: "rename",
  DELETE: "delete",
  COPY: "copy",
  PASTE: "paste",
  /** Pastes and removes the source. */
  MOVE: "move",
  UPLOAD: "upload",
  UPLOAD_FOLDER: "upload-folder",
  DOWNLOAD: "download",
  LOOK: "look",
  INFO: "info",
  JOB_PANEL: "job-panel",
  JOB_DETAIL: "job-detail",
  CANCEL: "cancel",
  RESUME: "resume",
  DISMISS: "dismiss",
  RESELECT: "reselect",
  REMOTE_ADD: "remote-add",
  REMOTE_EDIT: "remote-edit",
  REMOTE_REMOVE: "remote-remove",
  SETTING: "setting",
  /** The four below are in Settings, which has to be open. */
  UPDATE_CHECK: "update-check",
  /** Ticks or clears the daily look. */
  UPDATE_DAILY: "update-daily",
  /** Ticks or clears the reports. */
  REPORT_SEND: "report-send",
  CACHE_CLEAR: "cache-clear",
  SIGN_IN: "sign-in",
  QUIT: "quit"
} as const
export type Command = ValueOf<typeof Command>

/** Where a command is given. A step without one leaves it to the player. */
export const Route = {
  KEY: "key",
  TOOLBAR: "toolbar",
  /** The context menu of what `on` names, or of the empty space. */
  CONTEXT: "context"
} as const
export type Route = ValueOf<typeof Route>

/** Menus and options with a value. */
export const Choice = {
  SORT: "sort",
  ORDER: "order",
  GROUP: "group",
  ICON_SIZE: "icon-size",
  ITEM_INFO: "item-info",
  DETAIL: "detail"
} as const
export type Choice = ValueOf<typeof Choice>

export const Key = {
  UP: "up",
  DOWN: "down",
  LEFT: "left",
  RIGHT: "right",
  HOME: "home",
  END: "end",
  ENTER: "enter",
  ESCAPE: "escape",
  SPACE: "space"
} as const
export type Key = ValueOf<typeof Key>

export const Hold = { SHIFT: "shift", COMMAND: "command", OPTION: "option" } as const
export type Hold = ValueOf<typeof Hold>

export const Field = {
  NAME: "name",
  FILTER: "filter",
  REGION: "region",
  ACCESS_KEY: "access-key",
  SECRET_KEY: "secret-key",
  PASSWORD: "password"
} as const
export type Field = ValueOf<typeof Field>

/** What rows and files can be let go of on. */
export const Spot = {
  /** A folder's row. */
  ROW: "row",
  /** The empty part of a column, named by its folder. */
  COLUMN: "column",
  BUCKET: "bucket",
  /** A step of the path bar. */
  STEP: "step"
} as const
export type Spot = ValueOf<typeof Spot>

const File = Schema.Struct({ name: Schema.String, text: Schema.String })
const Target = Schema.Struct({ spot: Schema.Enum(Spot), name: Schema.String })
const held = Schema.optionalKey(Schema.Array(Schema.Enum(Hold)))

export const Gesture = Schema.TaggedUnion({
  /** `on` names a row, a job, a bucket or a remote where the command is not about the selection. */
  Press: {
    command: Schema.Enum(Command),
    by: Schema.optionalKey(Schema.Enum(Route)),
    on: Schema.optionalKey(Schema.String),
    /** What the file chooser answers, for commands that open one. */
    file: Schema.optionalKey(Schema.Array(File)),
    /** What is typed into the form that the command sends. */
    text: Schema.optionalKey(Schema.String),
    /** A person tries it and may find it disabled. Never missing: what is seen then tells that nothing happened. */
    attempt: Schema.optionalKey(Schema.Boolean)
  },
  /** Ticks an item: a `SortField`, a `SortOrder`, a `GroupField`, an `IconSize`, or "on" and "off". */
  Choose: {
    menu: Schema.Enum(Choice),
    item: Schema.String,
    by: Schema.optionalKey(Schema.Enum(Route)),
    /** The next gesture comes at once, before the server has answered this one. */
    quick: Schema.optionalKey(Schema.Boolean)
  },
  /** One click on a row by its name. In columns the row may be in any of them. */
  Click: { row: Schema.String, hold: held },
  DoubleClick: { row: Schema.String },
  /** A click on the empty space after the rows. */
  ClickEmpty: {},
  /** A step of the path bar, or a bucket in the sidebar. */
  ClickPlace: { spot: Schema.Enum(Spot), name: Schema.String },
  Key: { key: Schema.Enum(Key), hold: held },
  /** Letters for whatever has the keyboard. */
  Type: { text: Schema.String },
  /** Replaces the text of a field. */
  Fill: { field: Schema.Enum(Field), text: Schema.String },
  /** Sends the open form with its main button. */
  Submit: {},
  /** Agrees to the questions that this app asks before it begins the work, if it asks any. */
  Agree: {},
  /** Answers the question about a taken name. */
  Answer: { choice: Schema.Enum(ConflictChoice), everyItem: Schema.Boolean },
  Drag: {
    row: Schema.Array(Schema.String),
    onto: Target,
    hold: held,
    /** The keys are down before the mouse is. Without it they are pressed on the way. */
    early: Schema.optionalKey(Schema.Boolean)
  },
  /** Files from the computer. Without `onto` they fall on the empty space of the open folder. */
  DropFile: { file: Schema.Array(File), onto: Schema.optionalKey(Target) },
  /** Nobody touches anything for so long. */
  Rest: { millis: Schema.Int },
  /** The pretend provider answers with the rest: the open listing goes to its next stage. */
  Arrive: {},
  /** From now on the server does, or does not, answer which of the selected rows are still there. */
  Check: { answer: Schema.Boolean },
  /** The server or the helper goes away. */
  Lose: {},
  /** It would answer again. Nobody tells the app. */
  Regain: {},
  /** The app closes and is opened again with whatever it saved. */
  Restart: {}
})
export type Gesture = typeof Gesture.Type

// ---- What can be seen

/** One line of a listing in reading order: a header, or a row by its name. */
const Line = Schema.Union([Schema.Struct({ header: Schema.String }), Schema.Struct({ row: Schema.String })])
export type Line = typeof Line.Type

export const Dialog = {
  /** Work that waits for an agreement. */
  PLAN: "plan",
  CONFLICT: "conflict",
  NEW_FOLDER: "new-folder",
  LOOK: "look",
  VIEW_OPTION: "view-option",
  REMOTE: "remote",
  REMOTE_REMOVE: "remote-remove",
  SETTING: "setting",
  SIGN_IN: "sign-in",
  QUIT: "quit"
} as const
export type Dialog = ValueOf<typeof Dialog>

export const Note = {
  /** Says that this folder has nothing to show. */
  EMPTY: "empty",
  /** Says that the rows are only those loaded so far, whether loading goes on or has paused. */
  PARTIAL: "partial",
  /** Says that groups appear when loading pauses or ends. */
  GROUP_LATER: "group-later",
  /** Says that the connection is lost. */
  AWAY: "away",
  /** Says that nobody could tell whether the selected rows are still there. */
  UNSURE: "unsure"
} as const
export type Note = ValueOf<typeof Note>

/** What reached the server or the helper, whatever calls it took. */
export const Act = {
  COPY: "copy",
  MOVE: "move",
  RENAME: "rename",
  DELETE: "delete",
  NEW_FOLDER: "new-folder",
  UPLOAD: "upload",
  DOWNLOAD: "download",
  OPEN_APP: "open-app",
  RELOAD: "reload",
  RELOAD_BUCKET: "reload-bucket",
  LOAD_MORE: "load-more",
  RESOLVE: "resolve",
  CANCEL: "cancel",
  RESUME: "resume",
  DISMISS: "dismiss",
  REMOTE_SAVE: "remote-save",
  REMOTE_REMOVE: "remote-remove",
  UPDATE_CHECK: "update-check",
  UPDATE_CHOOSE: "update-choose",
  REPORT_CHOOSE: "report-choose",
  CACHE_CLEAR: "cache-clear"
} as const
export type Act = ValueOf<typeof Act>

const text = Schema.NullOr(Schema.String)
const observed = {
  /** The path bar: remote, bucket and folders. */
  place: Schema.Array(Schema.String),
  view: Schema.Enum(ViewMode),
  sort: Schema.Struct({ field: Schema.Enum(SortField), order: Schema.Enum(SortOrder) }),
  group: Schema.Enum(GroupField),
  iconSize: Schema.Enum(IconSize),
  /**
   * One list of lines, or one for each column from the open bucket's on. The Mac's first column, with the buckets, is
   * left out, and so is the one with details.
   */
  pane: Schema.Array(Schema.Array(Line)),
  /** Which of `pane` has the keyboard. The bucket's own column is 0 in both apps. */
  active: Schema.Int,
  /** Names that an action would touch now, in reading order. The way down to an open column is not among them. */
  selection: Schema.Array(Schema.String),
  /** Names with a line of facts under their icon. */
  itemInfo: Schema.Array(Schema.String),
  /** Whose facts the details column shows. */
  detail: text,
  /** Whose facts Get Info shows. */
  info: text,
  /** Quick Look, or the large part of the gallery. "none" is an icon with a reason. `text` is all of it, drawn. */
  preview: Schema.NullOr(Schema.Struct({ name: Schema.String, kind: Schema.Enum(PreviewKind), text })),
  note: Schema.Array(Schema.Enum(Note)),
  dialog: Schema.NullOr(Schema.Enum(Dialog)),
  /** The text of the field that renames a row. Null when no row is being renamed. */
  rename: text,
  /** Every remote, and the buckets of the one that is open. Null when the sidebar is folded away. */
  sidebar: Schema.NullOr(Schema.Struct({ remote: Schema.Array(Schema.String), bucket: Schema.Array(Schema.String) })),
  /** The panel with the jobs, newest first. Null when it is closed. */
  job: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        label: Schema.String,
        state: Schema.Enum(JobState),
        /** In the order of `JobAction`. */
        action: Schema.Array(Schema.Enum(JobAction))
      })
    )
  ),
  /** Names of the items that the open details of a job list. */
  report: Schema.NullOr(Schema.Array(Schema.String)),
  /**
   * What was asked of the server since the last look, in order. `item` holds readable paths such as
   * "photo/trip/sun.jpg", or the names of local files, jobs and remotes, sorted as plain text. `target` is a folder's
   * path, a new name or a choice.
   */
  done: Schema.Array(Schema.Struct({ act: Schema.Enum(Act), item: Schema.Array(Schema.String), target: text }))
} as const

export const Observation = Schema.Struct({
  place: Schema.optionalKey(observed.place),
  view: Schema.optionalKey(observed.view),
  sort: Schema.optionalKey(observed.sort),
  group: Schema.optionalKey(observed.group),
  iconSize: Schema.optionalKey(observed.iconSize),
  pane: Schema.optionalKey(observed.pane),
  active: Schema.optionalKey(observed.active),
  selection: Schema.optionalKey(observed.selection),
  itemInfo: Schema.optionalKey(observed.itemInfo),
  detail: Schema.optionalKey(observed.detail),
  info: Schema.optionalKey(observed.info),
  preview: Schema.optionalKey(observed.preview),
  note: Schema.optionalKey(observed.note),
  dialog: Schema.optionalKey(observed.dialog),
  rename: Schema.optionalKey(observed.rename),
  sidebar: Schema.optionalKey(observed.sidebar),
  job: Schema.optionalKey(observed.job),
  report: Schema.optionalKey(observed.report),
  done: Schema.optionalKey(observed.done)
})
export interface Observation extends Schema.Schema.Type<typeof Observation> {}
type Part = keyof Observation

const isPart = (name: string): name is Part => Object.hasOwn(observed, name)

// ---- Files

export const Scenario = Schema.Struct({
  name: Schema.NonEmptyString,
  feature: Schema.Enum(Feature),
  start: Schema.Struct({
    /** What the app finds saved when it opens. */
    desk: Desk,
    /** Jobs the server already has. */
    job: Schema.Array(Job),
    /** False when a person has to sign in first, with this password. */
    password: Schema.optionalKey(Schema.String)
  }),
  /** Gestures, then one look at the screen. */
  act: Schema.NonEmptyArray(Schema.Struct({ do: Schema.Array(Gesture), see: Observation }))
})
export interface Scenario extends Schema.Schema.Type<typeof Scenario> {}
export const ScenarioFile = Schema.Struct({ scenario: Schema.Array(Scenario) })

/** What the pretend server of each app answers, recorded from the real one. */
export const World = Schema.Struct({
  remote: Schema.Array(Schema.Struct({ remote: Remote, bucket: Schema.Array(BucketName) })),
  listing: Schema.Array(
    Schema.Struct({
      target: ListingTarget,
      /** `ListingMore`, an `Arrive` or `ListingRefresh` goes to the next one, by the phase of this one. */
      stage: Schema.NonEmptyArray(
        Schema.Struct({
          phase: Schema.Enum(ListingPhase),
          /** In the provider's order, which is also what an unsorted listing shows. */
          row: Schema.Array(Row),
          /** Every choice of field, order and group. Empty while rows are not sorted. */
          arrangement: Schema.Array(
            Schema.Struct({
              field: Schema.Enum(SortField),
              order: Schema.Enum(SortOrder),
              group: Schema.Enum(GroupField),
              /** Positions in `row`. A filter leaves some out and makes the counts of `span` smaller. */
              offset: Schema.Array(Schema.Int),
              span: Schema.Array(ListingGroup)
            })
          )
        })
      )
    })
  ),
  object: Schema.Array(
    Schema.Struct({
      key: ObjectKey,
      /** Answer to `PreviewDescribe`. */
      preview: Preview,
      /** The object's bytes, when it is a text. */
      text: Schema.optionalKey(Schema.String),
      /** What the header of an image claims, when a preview may read it. */
      pixel: Schema.optionalKey(Schema.Struct({ width: Schema.Int, height: Schema.Int }))
    })
  ),
  /** Names that the details of a job list, by job label. */
  report: Schema.Array(Schema.Struct({ job: Schema.String, item: Schema.Array(Schema.String) }))
})
export interface World extends Schema.Schema.Type<typeof World> {}

/** What one player saw. It holds no verdict: only the check compares it with what should be there. */
export const Report = Schema.Struct({
  platform: Schema.Enum(Platform),
  run: Schema.String,
  result: Schema.Array(
    Schema.Struct({
      scenario: Schema.String,
      /** One for each act that was reached, with at least the parts that the act asks for. */
      seen: Schema.Array(Observation),
      /** The gesture that could not be made because the app has no such control or has it disabled. */
      missing: Schema.NullOr(Schema.Struct({ act: Schema.Int, gesture: Schema.Int })),
      /** A crash or a timeout. */
      error: Schema.NullOr(Schema.String)
    })
  )
})
export interface Report extends Schema.Schema.Type<typeof Report> {}

// ---- Checks

interface Gap {
  readonly miss: string
  readonly instead?: Readonly<Record<string, unknown>>
  readonly reason: string
}
const gapOf = (platform: Platform): ReadonlyMap<string, Gap> => new Map(Object.entries(FeatureGap[platform]))

const partOf = (see: Observation) => Object.keys(see).filter(isPart)
const commandOf = (gesture: Gesture | undefined) => (gesture?._tag === "Press" ? gesture.command : undefined)

/**
 * What an app with this gap must show: all that the scenario asks for, with the declared difference put into the
 * missing part. So the part still has to be there, and about the same object.
 */
const lackOf = (see: Observation, gap: Gap | undefined): Readonly<Record<string, unknown>> => {
  if (gap?.instead === undefined || !isPart(gap.miss)) return see
  const whole = see[gap.miss]
  // Null is the absence of this part, which no app lacks.
  if (typeof whole !== "object" || whole === null) return see
  return { ...see, [gap.miss]: { ...whole, ...gap.instead } }
}

/** What is wrong with the scenarios themselves. */
export const ScenarioProblem = (scenario: ReadonlyArray<Scenario>): ReadonlyArray<string> => {
  const problem: string[] = []
  const seen = new Set<string>()
  for (const { act, name } of scenario) {
    if (seen.has(name)) problem.push(`Two scenarios are called "${name}".`)
    seen.add(name)
    act.forEach(({ see }, at) => {
      if (partOf(see).length === 0) problem.push(`"${name}" looks at nothing in act ${at + 1}.`)
    })
  }
  for (const feature of Object.values(Feature)) {
    const own = scenario.filter((one) => one.feature === feature)
    if (own.length === 0) problem.push(`No scenario plays "${feature}".`)
    for (const platform of Object.values(Platform)) {
      const gap = gapOf(platform).get(feature)
      if (!gap) continue
      for (const { act, name } of own) {
        const shown = act.some(
          (one) => !Equal.equals(lackOf(one.see, gap), one.see) || one.do.some((it) => commandOf(it) === gap.miss)
        )
        if (!shown) problem.push(`"${name}" never comes to "${gap.miss}", which ${platform} is said to lack.`)
      }
    }
  }
  return problem
}

const judge = (scenario: Scenario, result: Report["result"][number], gap: Gap | undefined): string | undefined => {
  const { error, missing, seen } = result
  if (error !== null) return `It broke off: ${error}`
  const reached = missing === null ? scenario.act.length : missing.act
  if (seen.length !== reached) return `It reports ${seen.length} looks instead of ${reached}.`
  /** The first difference from what an app must show, with a gap or without one. */
  const wrong = (lack: Gap | undefined) => {
    for (const [at, { see }] of scenario.act.slice(0, reached).entries()) {
      const wanted = lackOf(see, lack)
      for (const part of partOf(see)) {
        const [expected, found] = [wanted[part], seen[at]?.[part]]
        if (Equal.equals(expected, found)) continue
        return `Act ${at + 1}, ${part}: expected ${JSON.stringify(expected)}, but saw ${JSON.stringify(found)}.`
      }
    }
  }
  if (missing !== null) {
    const gesture = scenario.act[missing.act]?.do[missing.gesture]
    if (!gesture) return "It reports a gesture as missing that the scenario does not have."
    return gap && commandOf(gesture) === gap.miss
      ? wrong(undefined)
      : (wrong(undefined) ?? `Act ${missing.act + 1}: nobody can do ${JSON.stringify(gesture)} here.`)
  }
  if (gap && wrong(undefined) === undefined) {
    return `It passes, although "${gap.miss}" is said to be missing: ${gap.reason}`
  }
  return wrong(gap)
}

/** Compares what a player saw with what it should have seen. Empty means parity, except for the declared gaps. */
export const ReportProblem = (
  scenario: ReadonlyArray<Scenario>,
  report: Report,
  expected: { readonly platform: Platform; readonly run: string }
): ReadonlyArray<string> => {
  const { platform, run } = expected
  if (report.platform !== platform) return [`${platform}: the report is from ${report.platform}.`]
  if (report.run !== run) return [`${platform}: the report is from another run.`]
  const gap = gapOf(platform)
  const problem = scenario.flatMap((one) => {
    const [result, ...more] = report.result.filter((item) => item.scenario === one.name)
    const detail = !result
      ? "It was not played."
      : more.length > 0
        ? "It was reported more than once."
        : judge(one, result, gap.get(one.feature))
    return detail === undefined ? [] : [`${platform}, ${one.feature}, "${one.name}": ${detail}`]
  })
  const known = new Set(scenario.map(({ name }) => name))
  const unknown = report.result.filter((item) => !known.has(item.scenario))
  return [...problem, ...unknown.map((item) => `${platform}: nobody knows the scenario "${item.scenario}".`)]
}

const readReport = Schema.decodeUnknownResult(Schema.fromJsonString(Report))

/** The same for the file a player left, or for none. */
export const FileProblem = (
  scenario: ReadonlyArray<Scenario>,
  text: string | undefined,
  expected: { readonly platform: Platform; readonly run: string }
): ReadonlyArray<string> => {
  if (text === undefined) return [`${expected.platform}: the player left no report.`]
  return Result.match(readReport(text), {
    onFailure: (error) => [`${expected.platform}: the report cannot be read. ${error.message}`],
    onSuccess: (report) => ReportProblem(scenario, report, expected)
  })
}
