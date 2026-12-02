// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Supabase's card on `/integrations?integration=supabase`, as `page/infra-integrations/supabase/integration`:
 * the organization's projects, their Metrics, Logs and Drain switches, the Features switches that set
 * one on every project, Sync now, and the last hour's metrics rows on a minute clock.
 */
import { supabaseFlowSpec } from "./supabase-flow"
import { SupabaseFlowView } from "./supabase-flow-steps"
import { reportFlow } from "../../sources/connect/flow"
import { Command, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type SupabaseIntegrationStatus, SupabaseProjectUpdateRequest } from "@maple/domain/http"
import { SupabaseProjectRef } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Clock, Effect, Schema, Stream } from "effect"
import { resolveWindow } from "../../../../data/time-range"
import { SupabaseSwitchKind } from "../../../../page/infra-integrations/supabase/integration/supabase"
import { featureAcross } from "../../../../page/infra-integrations/supabase/integration/supabase-features"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import { SupabaseMetrics, SupabaseStatus } from "../../../queries/integrations"
import { type ProviderCardEvent, ProviderCardEvents, ProviderCardProps } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import { SupabaseCardMessage as Msg, SupabaseCardModel, initSupabaseCard } from "./supabase-model"
import { supabaseCardView } from "./supabase-view"

export { SupabaseCardMessage } from "./supabase-model"

/** Lists the organization's projects now instead of on the hourly cron. */
export class SyncSupabase extends Command.Service<SyncSupabase>()("integrations/SyncSupabase", {
	args: {},
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () =>
				client.integrations.supabaseSync().pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

const FIELD = {
	metrics: "metricsEnabled",
	logs: "logsEnabled",
	drain: "logDrainEnabled",
} as const satisfies Record<SupabaseSwitchKind, string>

/** One project switch's write; the status and rows re-read after it, whatever its outcome. */
export class SetSupabaseSwitch extends Command.Service<SetSupabaseSwitch>()(
	"integrations/SetSupabaseSwitch",
	{
		args: { ref: SupabaseProjectRef, kind: SupabaseSwitchKind, enabled: Schema.Boolean },
		error: LoadFailure,
		invalidates: () => [SupabaseStatus, SupabaseMetrics],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ ref, kind, enabled }) =>
				client.integrations
					.supabaseUpdateProject({
						params: { ref },
						payload: new SupabaseProjectUpdateRequest({ [FIELD[kind]]: enabled }),
					})
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** The toast title when a switch's write fails, by whether it turned the switch on. */
const FAILED_TITLE = {
	metrics: { on: "Couldn't start collecting metrics", off: "Couldn't stop collecting metrics" },
	logs: { on: "Couldn't start collecting logs", off: "Couldn't stop collecting logs" },
	drain: { on: "Couldn't create the log drain", off: "Couldn't remove the log drain" },
} as const satisfies Record<SupabaseSwitchKind, { readonly on: string; readonly off: string }>

const isConnected = (status: SupabaseIntegrationStatus | null): status is SupabaseIntegrationStatus =>
	status !== null && status.connected

export const SupabaseCardDef = Html.component({
	name: "SupabaseCard",
	props: ProviderCardProps,
	model: SupabaseCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: {
		status: { query: SupabaseStatus, args: ({ props }) => ({ orgId: props.orgId }) },
		// The last hour, snapped, against the card's clock; only once the clock is read and connected.
		metrics: {
			query: SupabaseMetrics,
			args: ({ props, model, queries }) => {
				const nowMs = model.clockMs ?? props.nowMs
				if (nowMs === 0 || !isConnected(successOf(keyedOf(queries.status).data))) return undefined
				const window = resolveWindow({ preset: "1h", snap: true, timeZone: props.timeZone }, nowMs)
				return { orgId: props.orgId, ...window }
			},
		},
	},
})

type Impl = Parameters<typeof SupabaseCardDef.make>[0]
type Queries = Parameters<Parameters<typeof SupabaseCardDef.view>[0]>[0]["queries"]

const statusOf = (queries: Queries) => successOf(keyedOf(queries.status).data)

const reread = RetryStatuses.make({ names: ["supabase"] })

const sync = SyncSupabase.make({}).pipe(
	Command.match({
		onSuccess: () => Msg.CompletedSync({ failure: null }),
		onFailure: (failure) => Msg.CompletedSync({ failure }),
	}),
)

const writeSwitch = (ref: SupabaseProjectRef, kind: SupabaseSwitchKind, enabled: boolean) =>
	SetSupabaseSwitch.make({ ref, kind, enabled }).pipe(
		Command.match({
			onSuccess: () => Msg.CompletedSwitch({ ref, kind, enabled, failure: null }),
			onFailure: (failure) => Msg.CompletedSwitch({ ref, kind, enabled, failure }),
		}),
		Command.afterRefetch("10 seconds"),
	)

const update: Impl["update"] = {
	ClickedSync: ($) => ($.model.isSyncing ? $ : $.evolve({ isSyncing: true }).run(sync)),
	// A failed sync still re-reads the status: the card stays connected and shows its error.
	CompletedSync: ($, { failure }) =>
		failure === null
			? $.evolve({ isSyncing: false }).run(reread)
			: $.evolve({ isSyncing: false }).run(
					reread,
					ShowToast.make({
						type: "error",
						title: "Couldn't sync Supabase",
						description: failure.message,
					}),
				),
	TickedClock: ($, { nowMs }) => $.evolve({ clockMs: nowMs }),
	// The callback no longer discovers projects; a sync lists them instead of the hourly cron.
	Connected: ($, { version }) =>
		version <= $.model.seenConnects
			? $
			: $.model.isSyncing
				? $.evolve({ seenConnects: version })
				: $.evolve({ seenConnects: version, isSyncing: true }).run(sync),
	// One write per project at a time; a second flip while one saves is ignored.
	ToggledSwitch: ($, { ref, kind, enabled }) =>
		Arr.some($.model.pending, (entry) => entry.ref === ref)
			? $
			: $.evolve({ pending: [...$.model.pending, { ref, kind, enabled, isSaved: false }] }).run(
					writeSwitch(ref, kind, enabled),
				),
	// One write per project, as its own switch sends; projects already writing are left as they are.
	ToggledFeature: ($, { kind }) => {
		const status = statusOf($.queries)
		if (!isConnected(status)) return $
		const across = featureAcross($.model.pending, status.projects, kind)
		const enabled = !across.isChecked
		return across.targets.length === 0
			? $
			: $.evolve({
					pending: [
						...$.model.pending,
						...Arr.map(across.targets, (ref) => ({ ref, kind, enabled, isSaved: false })),
					],
				}).run(...Arr.map(across.targets, (ref) => writeSwitch(ref, kind, enabled)))
	},
	// A success lands with its status re-read, which carries the value; a failure reverts and says why.
	CompletedSwitch: ($, { ref, kind, enabled, failure }) => {
		const next = $.evolve({ pending: Arr.filter($.model.pending, (entry) => entry.ref !== ref) })
		return failure === null
			? next
			: next.run(
					ShowToast.make({
						type: "error",
						title: enabled ? FAILED_TITLE[kind].on : FAILED_TITLE[kind].off,
						description: failure.message,
					}),
				)
	},
	ClickedConnect: ($) => $.emit(ProviderCardEvents.ClickedConnect()),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "supabase" })),
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
}

const flowInputsOf = (props: ProviderCardProps, model: SupabaseCardModel, queries: Queries) => ({
	props,
	model,
	status: statusOf(queries),
	metrics: keyedOf(queries.metrics),
	nowMs: model.clockMs ?? props.nowMs,
})

export const supabaseCardImpl: Impl = {
	init: ($) => $.set(initSupabaseCard($.props.connectedVersion)),
	update,
	subscriptions: ($) => [
		Subscription.make("supabase-clock", isConnected(statusOf($.queries)), (active) =>
			active
				? Stream.tick("1 minute").pipe(
						Stream.drop(1),
						Stream.mapEffect(() => Clock.currentTimeMillis),
						Stream.map((nowMs) => Msg.TickedClock({ nowMs })),
					)
				: Stream.empty,
		),
		Subscription.make("supabase-connected", $.props.connectedVersion, (version) =>
			version > 0 ? Stream.make(Msg.Connected({ version })) : Stream.empty,
		),
		reportFlow(
			$.props.flow === undefined ? null : supabaseFlowSpec(flowInputsOf($.props, $.model, $.queries)),
			(spec) => Msg.ReportedFlow({ spec }),
		),
	],
	view: (h, model) =>
		h.props.flow !== undefined
			? SupabaseFlowView(h, h.props.flow.stage, flowInputsOf(h.props, model, h.queries))
			: supabaseCardView(h, h.props, model, keyedOf(h.queries.status), keyedOf(h.queries.metrics)),
}

export const SupabaseCard = SupabaseCardDef.make(supabaseCardImpl)

export const mountSupabaseCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => SupabaseCard(h, { key: "supabase-card", props, onEmit: onEvent })

/** Every layer Supabase's card needs beyond the hub's. */
export const supabaseCardLayers = [
	SupabaseMetrics.layer,
	SyncSupabase.layer,
	SetSupabaseSwitch.layer,
] as const
