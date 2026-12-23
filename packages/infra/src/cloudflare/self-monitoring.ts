/**
 * Maple's own production self-monitoring declared via `@maple-dev/alchemy`:
 * - Alert rule for prod revision skew, generated directly from `PRD_LOCKSTEP_REVISION_SERVICES`
 *   so adding/removing a lockstep Worker never silently drifts from the alert SQL.
 * - Alert rule for dropped audit entries (`maple.audit.dropped`, docs/infra.md).
 * - Alert rule for rows the warehouse quarantined, read off the pollers' `warehouse_quarantine` tick.
 * - Uptime monitors for the instance's public endpoints (API `/health`, web, ingest, status).
 *
 * Inert outside `prd` or when `MAPLE_OPS_API_KEY` is unset, so dev/preview and existing deploys
 * never fail before the key is provisioned.
 */
import * as Maple from "@maple-dev/alchemy"
import { DEPLOYMENT_ENV_SQL } from "@maple/domain/tinybird/semconv-renames"
import { adopt } from "alchemy/AdoptPolicy"
import { Array as Arr, Effect, Option, String as Str } from "effect"
import { optionalPlain, PRD_LOCKSTEP_REVISION_SERVICES } from "../env.ts"
import type { MapleRegion } from "../region.ts"
import { resolveAs } from "../secret-guard.ts"
import { opsApiKey } from "./self-source-maps.ts"
import type { MapleDomains, MapleStage } from "./stage.ts"

const sqlQuote = (value: string): string => `'${Str.replaceAll("'", "''")(value)}'`

/**
 * ClickHouse SQL counting distinct `service.version` values reported across all lockstep prod
 * Workers in the evaluation window for `region`. A value > 1 means a partial deploy split prod.
 */
export const buildProdRevisionSkewSql = (services: ReadonlyArray<string>, region: MapleRegion): string => {
	const serviceList = Arr.join(Arr.map(services, sqlQuote), ", ")
	return Arr.join(
		[
			"SELECT uniqExact(ResourceAttributes['service.version']) AS value",
			"FROM otel_traces",
			"WHERE $__orgFilter",
			"  AND $__timeFilter(Timestamp)",
			`  AND ServiceName IN (${serviceList})`,
			`  AND ${DEPLOYMENT_ENV_SQL} = 'production'`,
			`  AND ResourceAttributes['maple.region'] = ${sqlQuote(region)}`,
			"  AND ResourceAttributes['service.version'] != ''",
		],
		"\n",
	)
}

/**
 * ClickHouse SQL counting spans where audit queue delivery failed twice (`maple.audit.dropped`),
 * per docs/infra.md.
 */
export const buildAuditDroppedSql = (region: MapleRegion): string =>
	Arr.join(
		[
			"SELECT count() AS value",
			"FROM otel_traces",
			"WHERE $__orgFilter",
			"  AND $__timeFilter(Timestamp)",
			`  AND ${DEPLOYMENT_ENV_SQL} = 'production'`,
			`  AND ResourceAttributes['maple.region'] = ${sqlQuote(region)}`,
			"  AND toInt64OrZero(SpanAttributes['maple.audit.dropped']) > 0",
		],
		"\n",
	)

/** Minutes of delay at which Maple AI Alerts decisions start to expire unsent. */
const SMART_ALERTS_MAX_DELAY_MINUTES = 15

/**
 * ClickHouse SQL for how far behind Maple AI Alerts scoring is, in minutes: nine in ten orgs are at
 * most this late. Reads the API's report log over a day: an org that goes silent keeps counting as
 * later and later, and a worker that sends nothing at all reads as a day.
 */
export const buildSmartAlertsDelaySql = (): string =>
	Arr.join(
		[
			"SELECT if(count() = 0, 1440, quantile(0.9)(behind)) AS value",
			"FROM (",
			"  SELECT (toUnixTimestamp($__endTime) - max(toUInt32OrZero(LogAttributes['through']))) / 60 AS behind",
			"  FROM logs",
			"  WHERE $__orgFilter",
			"    AND $__timeFilter(TimestampTime)",
			"    AND ServiceName = 'maple-api'",
			"    AND Body = 'Smart Alerts shadow report'",
			"  GROUP BY LogAttributes['orgId']",
			")",
		],
		"\n",
	)

/** A stray malformed row is not worth a message; a sender with a bad metric passes this in minutes. */
const QUARANTINED_ROWS_PER_HOUR = 100

/** What the rule reads when the check itself has gone silent; no real count looks like it. */
const QUARANTINE_CHECK_SILENT = 999_999

/**
 * ClickHouse SQL for the rows `region`'s warehouse quarantined over an hour, as the pollers'
 * `warehouse_quarantine` tick last counted them. The tick logs its zeros too, so no count at all means
 * the check is broken, and reads as a breach.
 */
export const buildQuarantinedRowsSql = (region: MapleRegion): string =>
	Arr.join(
		[
			`SELECT if(count() = 0, ${QUARANTINE_CHECK_SILENT}, max(toUInt64OrZero(LogAttributes['maple.pollers.quarantinedRows']))) AS value`,
			"FROM logs",
			"WHERE $__orgFilter",
			"  AND $__timeFilter(TimestampTime)",
			"  AND ServiceName = 'pollers'",
			`  AND ${DEPLOYMENT_ENV_SQL} = 'production'`,
			`  AND ResourceAttributes['maple.region'] = ${sqlQuote(region)}`,
			"  AND LogAttributes['maple.pollers.tick'] = 'warehouse_quarantine'",
			// A failed tick logs the same tick name without a count; it is not a report.
			"  AND LogAttributes['maple.pollers.quarantinedRows'] != ''",
		],
		"\n",
	)

const parseDestinationIds = (raw: string | undefined): Array<string> =>
	raw === undefined ? [] : Arr.filter(Arr.map(Str.split(raw, ","), Str.trim), Str.isNonEmpty)

export const declareSelfMonitoring = (input: {
	readonly stage: MapleStage
	readonly region: MapleRegion
	readonly domains: MapleDomains
}) =>
	Effect.gen(function* () {
		if (input.stage.kind !== "prd") return
		const key = yield* resolveAs("deploy", opsApiKey)
		if (Option.isNone(key)) return

		const { MAPLE_OPS_ALERT_DESTINATION_IDS } = yield* optionalPlain("MAPLE_OPS_ALERT_DESTINATION_IDS")
		const destinationIds = parseDestinationIds(MAPLE_OPS_ALERT_DESTINATION_IDS)
		const regionLabel = Str.toUpperCase(input.region)
		const suffix = input.region === "us" ? "" : ` (${regionLabel})`

		// Raw-query alert rules require at least one destination (or escalation chain) on the v2 API.
		// Leave alert rules unmanaged until MAPLE_OPS_ALERT_DESTINATION_IDS is configured, while still
		// managing uptime monitors (which allow empty destinations).
		if (destinationIds.length > 0) {
			yield* Maple.AlertRule("self-alert-prod-revision-skew", {
				name: `Prod revision skew — a Worker missed the deploy${suffix}`,
				severity: "critical",
				signal_type: "raw_query",
				raw_query_sql: buildProdRevisionSkewSql(PRD_LOCKSTEP_REVISION_SERVICES, input.region),
				raw_query_reducer: "max",
				comparator: "gt",
				threshold: 1,
				window_minutes: 15,
				consecutive_breaches_required: 2,
				destination_ids: destinationIds,
				tags: ["self-ops", `region:${input.region}`],
				notes: "Managed by alchemy.run.ts from PRD_LOCKSTEP_REVISION_SERVICES. Fires when lockstep prod Workers report more than one service.version.",
			}).pipe(adopt(true))

			yield* Maple.AlertRule("self-alert-audit-dropped", {
				name: `Audit entry dropped${suffix}`,
				severity: "critical",
				signal_type: "raw_query",
				raw_query_sql: buildAuditDroppedSql(input.region),
				raw_query_reducer: "sum",
				comparator: "gt",
				threshold: 0,
				window_minutes: 15,
				destination_ids: destinationIds,
				tags: ["self-ops", "audit", `region:${input.region}`],
				notes: "Managed by alchemy.run.ts. Fires on any non-zero maple.audit.dropped span attribute (docs/infra.md).",
			}).pipe(adopt(true))

			yield* Maple.AlertRule("self-alert-warehouse-quarantine", {
				name: `Warehouse is quarantining rows${suffix}`,
				severity: "warning",
				signal_type: "raw_query",
				raw_query_sql: buildQuarantinedRowsSql(input.region),
				raw_query_reducer: "max",
				comparator: "gt",
				threshold: QUARANTINED_ROWS_PER_HOUR,
				// Four ticks: a late or failed one neither resolves the incident nor reads as silence.
				window_minutes: 60,
				destination_ids: destinationIds,
				tags: ["self-ops", "warehouse", `region:${input.region}`],
				notes: "Managed by alchemy.run.ts. Tinybird accepted the insert but refused the rows. The pollers log names the datasources (maple.pollers.quarantinedDatasources); the reason and the org are in <datasource>_quarantine (c__error, OrgId). A value of 999999 means the check has not reported for an hour: look for 'Poller tick failed' in the pollers logs.",
			}).pipe(adopt(true))

			// The worker runs in the US alone.
			if (input.region === "us") {
				yield* Maple.AlertRule("self-alert-smart-alerts-delay", {
					name: "Maple AI Alerts worker late or silent",
					severity: "critical",
					signal_type: "raw_query",
					raw_query_sql: buildSmartAlertsDelaySql(),
					raw_query_reducer: "max",
					comparator: "gt",
					threshold: SMART_ALERTS_MAX_DELAY_MINUTES,
					// Long enough that an org the worker stopped reporting stays in the count.
					window_minutes: 1440,
					consecutive_breaches_required: 4,
					destination_ids: destinationIds,
					tags: ["self-ops", "smart-alerts"],
					notes: "Managed by alchemy.run.ts. Decisions older than 15 minutes are never sent. See the maple-smart-alerts service's smart_alerts.schedule spans for how many orgs are behind.",
				}).pipe(adopt(true))
			}
		}

		const monitors: ReadonlyArray<{
			readonly id: string
			readonly name: string
			readonly url: string | undefined
			readonly serviceName: string
		}> = [
			{
				id: "self-monitor-api",
				name: `Maple API health${suffix}`,
				url: input.domains.api ? `https://${input.domains.api}/health` : undefined,
				serviceName: "maple-api",
			},
			{
				id: "self-monitor-web",
				name: `Maple Web app${suffix}`,
				url: input.domains.web ? `https://${input.domains.web}/` : undefined,
				serviceName: "maple-web",
			},
			{
				id: "self-monitor-ingest",
				name: `Maple Ingest health${suffix}`,
				url: input.domains.ingest ? `https://${input.domains.ingest}/health` : undefined,
				serviceName: "ingest",
			},
			{
				id: "self-monitor-status",
				name: `Maple Status Worker${suffix}`,
				url: input.domains.status ? `https://${input.domains.status}/_health` : undefined,
				serviceName: "status",
			},
		]

		yield* Effect.forEach(
			Arr.filter(
				monitors,
				(
					monitor,
				): monitor is {
					readonly id: string
					readonly name: string
					readonly url: string
					readonly serviceName: string
				} => monitor.url !== undefined,
			),
			(monitor) =>
				Maple.UptimeMonitor(monitor.id, {
					name: monitor.name,
					config: { type: "http", url: monitor.url },
					interval_seconds: 60,
					failures_to_down: 2,
					service_name: monitor.serviceName,
					destination_ids: destinationIds,
				}),
			{ discard: true },
		)
	})
