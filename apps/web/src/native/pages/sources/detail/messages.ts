// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources/$sourceId`'s messages, its usage read and the writes its header makes. */
import { Command, Query, UiSchema } from "@effect/ui"
import { V2SourceUsage } from "@maple/domain/http/v2"
import { SourceId } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as ChartMessages from "@maple/views/charts/chart"
import { Clock, DateTime, Effect, Schema } from "effect"
import { IdleTtl } from "../../../../data/idle-ttl"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { cachedRead } from "../../../queries/define"
import { SourcesListTag } from "../../../queries/sources"
import { ConnectionEvent } from "./connection-events"

const HOUR_MS = 3_600_000

export const SourceDetailMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	GotChartMessage: { message: ChartMessages.Message },
	/** A pause menu pick: hours from now, or `null` until resumed. */
	PickedPause: { hours: Schema.NullOr(Schema.Number) },
	ClickedResume: {},
	ClickedRollToken: {},
	ClosedRollDialog: {},
	ConfirmedRoll: {},
	/** Settings' Delete source. */
	ClickedDelete: {},
	ClosedDeleteDialog: {},
	ConfirmedDelete: {},
	/** "Pause instead" in the delete dialog, and Settings' Pause: pauses until resumed. */
	ClickedPauseUntilResumed: {},
	CompletedPause: { failure: Schema.NullOr(LoadFailure) },
	CompletedResume: { failure: Schema.NullOr(LoadFailure) },
	CompletedRoll: {
		rolled: Schema.NullOr(Schema.Struct({ id: SourceId, secret: Schema.String })),
		failure: Schema.NullOr(LoadFailure),
	},
	CompletedDelete: { failure: Schema.NullOr(LoadFailure) },
	/** What the integration's card or header asked of the page. */
	GotConnectionEvent: { event: ConnectionEvent },
	ClickedRetry: {},
})
export type SourceDetailMessage = typeof SourceDetailMessage.Type
const Msg = SourceDetailMessage

/** One source's hourly volume over the last day, through the cache the Foldkit page read it from. */
export const sourceUsageRead = cachedRead({
	operation: "sources.usage",
	idleTtlMs: IdleTtl.retainedQuery,
	schema: V2SourceUsage,
	orgId: ({ orgId }: { readonly orgId: string; readonly id: SourceId }) => orgId,
	input: ({ id }) => ({ params: { id } }),
	load: ({ id }) =>
		Effect.flatMap(MapleApiV2Client, (client) => client.sources.usage({ params: { id } })).pipe(
			Effect.mapError(toLoadFailure),
		),
})

export class SourceUsage extends Query.Service<SourceUsage>()("maple/SourceUsage", {
	args: { orgId: Schema.String, id: SourceId },
	success: V2SourceUsage,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(sourceUsageRead.fetcher)
}

/** `Date.now()` for the relative times: on entry, and again after a write re-reads the source. */
export const ReadDetailClock = Command.make("sources/ReadDetailClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

const settle =
	<A>(done: (failure: LoadFailure | null) => SourceDetailMessage) =>
	<E, R>(effect: Effect.Effect<A, E, R>) =>
		effect.pipe(
			Effect.match({
				onSuccess: () => done(null),
				onFailure: (error) => done(toLoadFailure(error)),
			}),
		)

/** `pause({ until })`: `hours` from now, or `null` until resumed. The list is read again. */
export class PauseSource extends Command.Service<PauseSource>()("sources/Pause", {
	args: { id: SourceId, hours: Schema.NullOr(Schema.Number) },
	success: Msg,
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, hours }) =>
					Effect.flatMap(Clock.currentTimeMillis, (now) =>
						client.sources.pause({
							params: { id },
							payload: {
								until:
									hours === null
										? null
										: DateTime.formatIso(DateTime.makeUnsafe(now + hours * HOUR_MS)),
							},
						}),
					).pipe(settle((failure) => Msg.CompletedPause({ failure }))),
		),
	)
}

export class ResumeSourceDetail extends Command.Service<ResumeSourceDetail>()("sources/ResumeDetail", {
	args: { id: SourceId },
	success: Msg,
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.sources
						.resume({ params: { id } })
						.pipe(settle((failure) => Msg.CompletedResume({ failure }))),
		),
	)
}

export class RollSourceToken extends Command.Service<RollSourceToken>()("sources/Roll", {
	args: { id: SourceId },
	success: Msg,
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.sources.roll({ params: { id } }).pipe(
						Effect.match({
							onSuccess: (rolled) =>
								Msg.CompletedRoll({
									rolled: { id: rolled.id, secret: rolled.secret },
									failure: null,
								}),
							onFailure: (error) =>
								Msg.CompletedRoll({ rolled: null, failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

export class DeleteSource extends Command.Service<DeleteSource>()("sources/Delete", {
	args: { id: SourceId },
	success: Msg,
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.sources
						.delete({ params: { id } })
						.pipe(settle((failure) => Msg.CompletedDelete({ failure }))),
		),
	)
}

/** Try again on a failed list read. */
export class RetrySource extends Command.Service<RetrySource>()("sources/RetryDetail", {
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const detailCommandLayers = [
	SourceUsage.layer,
	PauseSource.layer,
	ResumeSourceDetail.layer,
	RollSourceToken.layer,
	DeleteSource.layer,
	RetrySource.layer,
] as const
