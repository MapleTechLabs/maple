// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts area's reads: live destinations, SLOs, uptime monitors and the services an alert can watch. */
import { SloId, UptimeMonitorId } from "@maple/domain"
import { V2Slo, V2UptimeMonitor } from "@maple/domain/http/v2"
import { AlertDestinationRowSchema } from "@maple/web-data/collections/alerts"
import { Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { readRecentServiceNames } from "../model/alerts/shared/services"
import { retrieveSlo } from "../model/alerts/shared/slo-commands"
import { BillingCustomerCache } from "../../data/billing-customer"
import { monitorAllowanceOf, MonitorAllowance } from "../model/kit/billing/uptime-allowance"
import { retrieveMonitor } from "../model/kit/uptime/commands"
import { readSupportedTimeZones } from "../../platform/time-zone"
import { LiveArgs, liveRows, liveRowsSchema, orgLiveQuery, watchedRows } from "./live"

/** Every query of SLOs; an SLO write invalidates it. */
export const SlosTag = Query.Tag("slos")

/** `alert_destinations_v2`, newest edit first. */
export class AlertDestinationRows extends Query.StreamService<AlertDestinationRows>()(
	"maple/AlertDestinationRows",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(AlertDestinationRowSchema),
	},
) {
	static readonly layer = this.toLayer(
		orgLiveQuery((set) =>
			liveRows((q) => q.from({ d: set.alertDestinations }).orderBy(({ d }) => d.updated_at, "desc")),
		),
	)
}

/** `alert_destinations_v2`, newest edit first, reporting `Unavailable` if sync fails or stalls. */
export class AlertDestinationLiveRows extends Query.StreamService<AlertDestinationLiveRows>()(
	"maple/AlertDestinationLiveRows",
	{
		args: LiveArgs,
		success: liveRowsSchema(AlertDestinationRowSchema),
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			orgLiveQuery((set) =>
				liveRows((q) =>
					q.from({ d: set.alertDestinations }).orderBy(({ d }) => d.updated_at, "desc"),
				),
			),
			(live) =>
				({ orgId, loadTimeoutMs }: { readonly orgId: string; readonly loadTimeoutMs: number }) =>
					watchedRows(`alert_destinations_v2:${orgId}`, loadTimeoutMs, live({ orgId })),
		),
	)
}

/** One SLO. */
export class RetrieveSlo extends Query.Service<RetrieveSlo>()("maple/RetrieveSlo", {
	args: { orgId: Schema.String, sloId: SloId },
	success: V2Slo,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SlosTag],
}) {
	static readonly layer = this.toLayer(({ sloId }) => retrieveSlo(sloId))
}

/** The services traced in the last day; empty when the read fails, so a picker still opens. */
export class RecentServiceNames extends Query.Service<RecentServiceNames>()("maple/RecentServiceNames", {
	args: { orgId: Schema.String },
	success: Schema.Array(Schema.String),
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(() =>
		readRecentServiceNames.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
	)
}

/** Every query of uptime monitors; a monitor write invalidates it. */
export const UptimeMonitorsTag = Query.Tag("uptimeMonitors")

/** One uptime monitor. */
export class RetrieveUptimeMonitor extends Query.Service<RetrieveUptimeMonitor>()(
	"maple/RetrieveUptimeMonitor",
	{
		args: { orgId: Schema.String, monitorId: UptimeMonitorId },
		success: V2UptimeMonitor,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [UptimeMonitorsTag],
	},
) {
	static readonly layer = this.toLayer(({ monitorId }) => retrieveMonitor(monitorId))
}

/** The org's monitor balance, read fresh (every create and delete moves it); `null` when billing fails. */
export class ReadMonitorAllowance extends Query.Service<ReadMonitorAllowance>()(
	"maple/ReadMonitorAllowance",
	{
		args: { orgId: Schema.String },
		success: Schema.NullOr(MonitorAllowance),
		staleTime: "0 seconds",
		tags: [UptimeMonitorsTag],
	},
) {
	static readonly layer = this.toLayer(({ orgId }) =>
		Effect.flatMap(Effect.service(BillingCustomerCache), (cache) =>
			cache.get({ orgId, refresh: true }),
		).pipe(
			Effect.map(monitorAllowanceOf),
			Effect.orElseSucceed(() => null),
		),
	)
}

/** The time zones this browser supports, for a cron schedule's zone. */
export class SupportedTimeZones extends Query.Service<SupportedTimeZones>()("maple/SupportedTimeZones", {
	args: {},
	success: Schema.Array(Schema.String),
	staleTime: "1 hour",
}) {
	static readonly layer = this.toLayer(() => readSupportedTimeZones)
}
