/** Put in place by `cmd/report.bun.ts` when a release is built. */
declare const FIND3R_REPORT_BUILD: string | undefined

/** To whom this build reports, for `TargetOf`. Empty in every build but a release. */
export const ReportBuild = typeof FIND3R_REPORT_BUILD === "undefined" ? "" : FIND3R_REPORT_BUILD
