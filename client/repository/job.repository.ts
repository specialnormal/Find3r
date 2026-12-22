import { Context, Effect, Layer, type Stream } from "effect"
import { Command, UiRpc } from "effect/ui"

import { FinderClient } from "@/client/adapter/finder.adapter"
import type { SessionExpired, StateError } from "@/shared/dto/error.dto"
import { WebRpc } from "@/shared/dto/finder.dto"
import { JobId, JobRequest, PlanEvent, type Job } from "@/shared/dto/job.dto"

const target = { group: WebRpc, client: FinderClient } as const
const plan = UiRpc.schemas({ group: WebRpc, tag: "JobPlan" })

/** Counts the items at the provider, then freezes them. Interrupting it drops the plan. */
export class PlanJob extends Command.Service<PlanJob>()("find3r/PlanJob", {
  args: { jobId: JobId, request: JobRequest },
  success: PlanEvent,
  error: plan.error,
  stream: true,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.map(FinderClient, (client) => (args) => UiRpc.wrapStream(client.JobPlan(args)))
  )
}

export class StartJob extends UiRpc.CommandService<StartJob>()("find3r/StartJob", { ...target, tag: "JobStart" }) {}

export class ResolveJob extends UiRpc.CommandService<ResolveJob>()("find3r/ResolveJob", {
  ...target,
  tag: "JobResolve"
}) {}

export class CancelJob extends UiRpc.CommandService<CancelJob>()("find3r/CancelJob", {
  ...target,
  tag: "JobCancel"
}) {}

export class ResumeJob extends UiRpc.CommandService<ResumeJob>()("find3r/ResumeJob", {
  ...target,
  tag: "JobResume"
}) {}

export class DismissJob extends UiRpc.CommandService<DismissJob>()("find3r/DismissJob", {
  ...target,
  tag: "JobDismiss"
}) {}

export class ReportQuery extends UiRpc.QueryService<ReportQuery>()("find3r/ReportQuery", {
  ...target,
  tag: "JobReport",
  staleTime: 0
}) {}

export interface JobRepositoryInterface {
  /** Every job now and after changes. */
  readonly feed: Stream.Stream<ReadonlyArray<Job>, StateError | SessionExpired | UiRpc.UiRpcError>
}

export class JobRepository extends Context.Service<JobRepository, JobRepositoryInterface>()("find3r/JobRepository") {}

export const JobRepositoryLayer = Layer.mergeAll(
  PlanJob.layer,
  StartJob.layer,
  ResolveJob.layer,
  CancelJob.layer,
  ResumeJob.layer,
  DismissJob.layer,
  ReportQuery.layer,
  Layer.effect(
    JobRepository,
    Effect.map(FinderClient, (client) => ({ feed: UiRpc.wrapStream(client.JobFeed()) }))
  )
)
