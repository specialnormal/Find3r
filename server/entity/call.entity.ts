import type { Effect, Stream } from "effect"
import type { Rpc, RpcGroup, RpcSchema } from "effect/rpc"

import type { HelperRpc, PageRpc } from "@/shared/dto/finder.dto"

type Every = RpcGroup.Rpcs<typeof HelperRpc> | RpcGroup.Rpcs<typeof PageRpc>

/**
 * The function that answers one RPC. Usecases type their public methods with it, so a controller only forwards
 * and a change to the wire contract fails to compile where the work is done.
 */
export type Call<Tag extends Every["_tag"]> = (payload: Rpc.Payload<Rpc.ExtractTag<Every, Tag>>) => Rpc.ExtractTag<
  Every,
  Tag
> extends {
  readonly successSchema: RpcSchema.Stream<infer A, infer E>
}
  ? Stream.Stream<A["Type"], E["Type"]>
  : Effect.Effect<Rpc.Success<Rpc.ExtractTag<Every, Tag>>, Rpc.Error<Rpc.ExtractTag<Every, Tag>>>
