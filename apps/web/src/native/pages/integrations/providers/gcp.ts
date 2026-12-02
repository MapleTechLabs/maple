// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Google Cloud's card on `/integrations?integration=gcp`, as `page/infra-integrations/gcp/integration`:
 * its connections with the usage band, their removal and cleanup scripts, and the configure wizard
 * (Edit data, Method, Set up). The status is read every 10 s while something waits on Google Cloud.
 */
import { Command, Subscription } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Clock, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { resolveWindow } from "../../../../data/time-range"
import { canManageOf, type ProviderCardEvent, type ProviderCardProps } from "../detail/provider-card"
import { keyedOf } from "../statuses"
import { connectorsOf, GcpCardDef, type Impl, nowOf } from "./gcp-def"
import { GcpCardMessage as Msg } from "./gcp-model"
import { ReadGcpRemoved } from "./gcp-queries"
import { refreshEveryMs } from "./gcp-rules"
import { gcpUpdate as update } from "./gcp-update"
import { gcpCardView } from "./gcp-view"

export { GcpCardMessage } from "./gcp-model"

export const gcpCardImpl: Impl = {
	init: ($) =>
		$.set({
			window: resolveWindow({ preset: "24h", snap: true, timeZone: $.props.timeZone }, $.props.nowMs),
			workloadFilter: "all",
			disconnect: null,
			removed: [],
			dismissingId: null,
			configure: null,
			configureOpens: 0,
			isWriting: false,
			clockMs: null,
		}).run(
			ReadGcpRemoved.make({ orgId: $.props.orgId }).pipe(
				Command.map((removed) => Msg.CompletedReadRemoved({ removed })),
			),
		),
	update,
	subscriptions: ($) => {
		const every = refreshEveryMs($.model, connectorsOf($.queries), nowOf($))
		const isLoaded = AsyncResult.isSuccess($.queries.status)
		return [
			Subscription.make(
				"gcp-requested-removal",
				$.props.requestsRemoval === true && isLoaded,
				(requested) => (requested ? Stream.make(Msg.RequestedRemoval()) : Stream.empty),
			),
			Subscription.make("gcp-refresh", every, (ms) =>
				ms === null
					? Stream.empty
					: Stream.tick(`${ms} millis`).pipe(
							Stream.drop(1),
							Stream.mapEffect(() => Clock.currentTimeMillis),
							Stream.map((nowMs) => Msg.TickedRefresh({ nowMs })),
						),
			),
		]
	},
	view: (h, model) =>
		gcpCardView(h, {
			props: h.props,
			model,
			status: keyedOf(h.queries.status),
			band: {
				logVolume: keyedOf(h.queries.logVolume),
				fleet: keyedOf(h.queries.fleet),
				inventory: keyedOf(h.queries.inventory),
			},
			disconnectScripts: keyedOf(h.queries.disconnectScripts),
			configureScripts: keyedOf(h.queries.configureScripts),
			nowMs: model.clockMs ?? h.props.nowMs,
			canManage: canManageOf(h.props),
		}),
}

export const GcpCard = GcpCardDef.make(gcpCardImpl)

export const mountGcpCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => GcpCard(h, { key: "gcp-card", props, onEmit: onEvent })
