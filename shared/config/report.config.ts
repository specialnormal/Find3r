import type { ValueOf } from "./value.config"

/** Whether anything is reported. */
export const ReportState = {
  ON: "on",
  /** The user said no, or what they said cannot be read. */
  OFF: "off",
  /** `FIND3R_REPORT` turned it off, whatever the user says. */
  OPERATOR: "operator",
  /** This build knows nobody to report to. */
  ABSENT: "absent"
} as const
export type ReportState = ValueOf<typeof ReportState>

export const ReportLimit = {
  /** After the notice was shown, for somebody who did not answer it. */
  GRACE: "1 hour",
  /** Between two reports. */
  REST: "60 seconds",
  /** From a defect, or from the moment reports may leave, to the report. */
  DELAY: "5 seconds",
  ANSWER: "5 seconds",
  /** Without a word from sentry.io on how long to wait. */
  PAUSE: "60 seconds",
  /** Defects of one day. Sentry's free plan takes 5,000 a month from everybody together. */
  CRASH: 5,
  FRAME: 30
} as const
