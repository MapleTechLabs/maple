// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The alerts hub's reads beside the live rows: deliveries, each section's list (SLOs with their
 * status, escalation chains, silences, maintenance windows) and each service's namespace.
 */
import { AlertDeliveryEventDocument, AlertMaintenanceWindowId } from "@maple/domain/http"
import {
	V2AlertMaintenanceWindow,
	V2AlertSilence,
	V2EscalationChain,
	V2OnCallSchedule,
	V2Slo,
	V2SloStatus,
} from "@maple/domain/http/v2"
import { formatWarehouseDateTime, snapRangeForCache } from "@maple/query-client"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { Command, Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Cause, Clock, Effect, Schema } from "effect"
import { listDeliveries, listDeliveriesRaw } from "../pages/alerts/model/shared/commands"
import { listEscalationChains } from "../pages/alerts/model/shared/escalation-chains"
import { listOnCallSchedules } from "../pages/alerts/model/shared/oncall-schedules"
import { listMaintenanceWindows, listWindowSilences } from "../pages/alerts/model/shared/maintenance-windows"
import { listSloRows } from "../pages/alerts/model/shared/slo-commands"
import { listSilences } from "../pages/alerts/model/shared/silences"
import { ServiceNamespaces, serviceNamespaces } from "../pages/alerts/hub/uptime-groups"
import { SlosTag } from "./alerts"
import { MonitorsTag, SilencesTag } from "./alerts-core"
import { EscalationChainsTag } from "./escalation"
import { OnCallSchedulesTag } from "./oncall"

/** Every read of the org's delivery log; a test send invalidates it. */
export const DeliveriesTag = Query.Tag("alert-deliveries")
/** Every read of maintenance windows; a window write invalidates it. */
export const MaintenanceWindowsTag = Query.Tag("alert-maintenance-windows")

/** The newest 100 deliveries, for the overview's counts. */
export class ListHubDeliveries extends Query.Service<ListHubDeliveries>()("maple/ListHubDeliveries", {
	args: { orgId: Schema.String },
	success: Schema.Array(AlertDeliveryEventDocument),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [DeliveriesTag],
}) {
	static readonly layer = this.toLayer(() => listDeliveries())
}

/**
 * The Routing tab's own read of the log: it draws the failure, which can carry no typed one (a 500
 * reads "An unexpected error occurred"), so the unexpected body is kept too.
 */
export class ListRoutingDeliveries extends Query.Service<ListRoutingDeliveries>()(
	"maple/ListRoutingDeliveries",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(AlertDeliveryEventDocument),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [DeliveriesTag],
	},
) {
	static readonly layer = this.toLayer(() =>
		listDeliveriesRaw().pipe(Effect.mapError((error) => toLoadFailure(Cause.die(error)))),
	)
}

export const SloListRow = Schema.Struct({ slo: V2Slo, status: Schema.NullOr(V2SloStatus) })
export type SloListRow = typeof SloListRow.Type

/** The org's SLOs, each beside its status (`null` when that read failed). */
export class ListSloRows extends Query.Service<ListSloRows>()("maple/ListSloRows", {
	args: { orgId: Schema.String },
	success: Schema.Array(SloListRow),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [SlosTag],
	persist: true,
}) {
	static readonly layer = this.toLayer(() => listSloRows)
}

/** The org's escalation chains. */
export class ListEscalationChains extends Query.Service<ListEscalationChains>()(
	"maple/ListEscalationChains",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(V2EscalationChain),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [EscalationChainsTag],
	},
) {
	static readonly layer = this.toLayer(() => listEscalationChains)
}

/** The org's silences, or every silence one maintenance window wrote. */
export class ListHubSilences extends Query.Service<ListHubSilences>()("maple/ListHubSilences", {
	args: { orgId: Schema.String, windowId: Schema.NullOr(AlertMaintenanceWindowId) },
	success: Schema.Array(V2AlertSilence),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SilencesTag],
}) {
	static readonly layer = this.toLayer(({ windowId }) =>
		windowId === null ? listSilences : listWindowSilences(windowId),
	)
}

/** The org's maintenance windows. */
export class ListMaintenanceWindows extends Query.Service<ListMaintenanceWindows>()(
	"maple/ListMaintenanceWindows",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(V2AlertMaintenanceWindow),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [MaintenanceWindowsTag],
	},
) {
	static readonly layer = this.toLayer(() => listMaintenanceWindows)
}

/** The on-call schedules, each with who is on call as the API reads it now, and when it was read. */
export class ListHubSchedules extends Query.Service<ListHubSchedules>()("maple/ListHubSchedules", {
	args: { orgId: Schema.String },
	success: Schema.Struct({ schedules: Schema.Array(V2OnCallSchedule), readAtMs: Schema.Number }),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OnCallSchedulesTag],
}) {
	static readonly layer = this.toLayer(() =>
		Effect.gen(function* () {
			const schedules = yield* listOnCallSchedules
			const readAtMs = yield* Clock.currentTimeMillis
			return { schedules, readAtMs }
		}),
	)
}

/** Each service's namespace over the last day, on the cache-snapped range the namespace switcher reads. */
export class ListServiceNamespaces extends Query.Service<ListServiceNamespaces>()(
	"maple/ListServiceNamespaces",
	{
		args: { orgId: Schema.String },
		success: ServiceNamespaces,
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const range = snapRangeForCache({
				startTime: formatWarehouseDateTime(
					Num.subtract(now, Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)),
				),
				endTime: formatWarehouseDateTime(now),
			})
			const response = yield* getServiceOverview({ data: range })
			return serviceNamespaces(response.data)
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

export const HubSection = Schema.Literals([
	"deliveries",
	"monitors",
	"slos",
	"chains",
	"schedules",
	"silences",
	"windows",
])
export type HubSection = typeof HubSection.Type

/** Reads the hub's lists again after a write elsewhere (Try again on a section, a window change). */
export class RefreshHubReads extends Command.Service<RefreshHubReads>()("alertsHub/Refresh", {
	args: { section: HubSection },
	invalidates: ({ section }) => [
		section === "deliveries"
			? DeliveriesTag
			: section === "monitors"
				? MonitorsTag
				: section === "slos"
					? SlosTag
					: section === "chains"
						? EscalationChainsTag
						: section === "schedules"
							? OnCallSchedulesTag
							: section === "silences"
								? SilencesTag
								: MaintenanceWindowsTag,
	],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
