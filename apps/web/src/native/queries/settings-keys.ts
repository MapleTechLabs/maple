// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Keys tab's read: the org's API keys, live from the `api_keys` shape. */
import { V2ApiKey } from "@maple/domain/http/v2"
import { rowsToV2ApiKeys } from "@maple/web-data/collections/api-keys"
import { Query } from "@effect/ui"
import { Effect, Schema, Stream } from "effect"
import { liveQueryStream } from "../../data/live-query"
import { collectionLoadFailed } from "../../page/kit/collection-load"
import { orgLiveQuery } from "./live"

/** The keys, or `Unavailable` when the sync failed or stalled before it delivered any. */
export const LiveApiKeys = Schema.Union([
	Schema.TaggedStruct("Rows", { rows: Schema.Array(V2ApiKey) }),
	Schema.TaggedStruct("Unavailable", {}),
])
export type LiveApiKeys = typeof LiveApiKeys.Type

/** Like the alerts hub: a keys list still empty after this shows the error block with Try again. */
export const KEYS_LOAD_TIMEOUT_MS = 10_000

/**
 * `api_keys`, newest first. `Unavailable` until the first rows, which win from then on: after a
 * Reconnect the failure stays up until the sync answers, so a retry does not flash the skeleton.
 */
export class ApiKeyRows extends Query.StreamService<ApiKeyRows>()("maple/ApiKeyRows", {
	args: { orgId: Schema.String, loadTimeoutMs: Schema.Number },
	success: LiveApiKeys,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			orgLiveQuery((set) =>
				liveQueryStream(
					(q) => q.from({ key: set.apiKeys }).orderBy(({ key }) => key.created_at, "desc"),
					(rows) => rowsToV2ApiKeys(rows),
				),
			),
			(live) =>
				({ orgId, loadTimeoutMs }: { readonly orgId: string; readonly loadTimeoutMs: number }) =>
					Stream.merge(
						Stream.map(live({ orgId }), (rows): LiveApiKeys => ({ _tag: "Rows", rows })),
						collectionLoadFailed(
							`api_keys:${orgId}`,
							(): LiveApiKeys => ({ _tag: "Unavailable" }),
							loadTimeoutMs,
						),
					).pipe(
						Stream.mapAccum(
							() => false,
							(hasRows, item): readonly [boolean, ReadonlyArray<LiveApiKeys>] =>
								item._tag === "Rows"
									? [true, [item]]
									: hasRows
										? [true, []]
										: [false, [item]],
						),
					),
		),
	)
}
