/**
 * Uptime monitors: Maple checks a URL, port or DNS name on a schedule, or waits for a job's
 * heartbeat pings. Anyone may list them; creating, changing and deleting needs an engineer or admin, like
 * the REST routes, since a monitor makes Maple request an operator-chosen host on a schedule.
 */
import { Number as Num, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { type UptimeMonitorRow } from "@maple/domain/mcp-outputs"
import { decodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import {
	UptimeIntervalSeconds,
	UptimeMonitorKind,
	UptimeMonitorStatus,
	type AlertDestinationId,
	type OrgId,
} from "@maple/primitives"
import { UptimeDnsRecordType, UptimeHttpMethod } from "@maple/domain/uptime"
import { UptimeMonitorsService } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { doc, type NextCall } from "../lib/tool-doc"
import {
	buildUptimeConfig,
	canWriteUptimeMonitors,
	DEFAULT_GRACE_SECONDS,
	pingCommand,
	toMcpUptimeError,
	toMonitorRow,
	updateUptimeConfig,
	type UptimeConfigFields,
} from "../lib/uptime-monitors"

const decodeInterval = (raw: number | undefined) =>
	raw === undefined
		? Effect.undefined
		: Schema.decodeEffect(UptimeIntervalSeconds)(raw).pipe(
				Effect.mapError(
					() =>
						new McpInvalidInputError({
							message: "interval_seconds must be a whole number from 30 to 3600.",
							parameter: "interval_seconds",
						}),
				),
			)

/** `interval_seconds` and `failures_to_down` drive probes; a heartbeat has neither. */
const refuseProbeSettingsForHeartbeat = (
	kind: UptimeMonitorKind,
	params: {
		readonly interval_seconds?: number | undefined
		readonly failures_to_down?: number | undefined
	},
) => {
	if (kind !== "heartbeat") return Effect.void
	if (params.interval_seconds !== undefined) {
		return Effect.fail(
			new McpInvalidInputError({
				message:
					"interval_seconds applies to http, tcp and dns monitors. A heartbeat's cadence is heartbeat_interval_seconds or cron, plus grace_seconds.",
				parameter: "interval_seconds",
			}),
		)
	}
	if (params.failures_to_down !== undefined) {
		return Effect.fail(
			new McpInvalidInputError({
				message:
					"failures_to_down applies to http, tcp and dns monitors. A heartbeat goes down once a ping is later than its schedule plus grace_seconds.",
				parameter: "failures_to_down",
			}),
		)
	}
	return Effect.void
}

const decodeDestinations = (raw: ReadonlyArray<string> | undefined) =>
	raw === undefined
		? Effect.undefined
		: Effect.forEach(raw, P.decodeResourceId("alertDestination", "destination_ids"))

/** A monitor by its id, REST id (`upm_…`) or exact name. */
const resolveMonitor = Effect.fnUntraced(function* (tool: string, orgId: OrgId, ref: string) {
	const service = yield* UptimeMonitorsService
	const monitors = yield* service.list(orgId).pipe(Effect.mapError(toMcpUptimeError(tool)))
	const id = decodePublicId(PublicIdPrefixes.uptimeMonitor, Str.trim(ref)) ?? Str.trim(ref)
	const matches = Arr.filter(monitors, (monitor) => monitor.id === id || monitor.name === Str.trim(ref))
	const [monitor] = matches
	if (monitor === undefined) {
		return yield* new McpInvalidInputError({
			message: `No uptime monitor named "${ref}". list_uptime_monitors lists them.`,
			parameter: "monitor",
		})
	}
	if (matches.length > 1) {
		return yield* new McpInvalidInputError({
			message: `${matches.length} uptime monitors match "${ref}"; pass one's id instead: ${Arr.join(
				Arr.map(matches, (m) => m.id),
				", ",
			)}.`,
			parameter: "monitor",
		})
	}
	return monitor
})

const percent = (ratio: number | null) => (ratio === null ? "-" : `${Num.multiply(ratio, 100).toFixed(1)}%`)

const lastCheckCell = (row: typeof UptimeMonitorRow.Type) => {
	if (row.kind === "heartbeat") return row.lastPingAt === null ? "no ping yet" : `ping ${row.lastPingAt}`
	const check = row.lastCheck
	if (check === null) return "not checked yet"
	const code = check.statusCode === null ? "" : ` ${check.statusCode}`
	const took = check.durationMs === null ? "" : ` in ${Num.round(check.durationMs, 0)} ms`
	return `${check.ok ? "ok" : "failed"}${code}${took} at ${Str.slice(0, 19)(check.at)}`
}

/** For a monitor that is down: its failing check's trace, then the service it belongs to. */
const downNext = (row: typeof UptimeMonitorRow.Type): ReadonlyArray<NextCall> => [
	...(row.lastCheck?.traceId != null
		? [
				doc.next(
					"inspect_trace",
					{
						trace_id: row.lastCheck.traceId,
						timestamp: Str.replace("T", " ")(Str.slice(0, 19)(row.lastCheck.at)),
					},
					`the failing check of "${row.name}"`,
				),
			]
		: []),
	...(row.serviceName === null
		? []
		: [doc.next("diagnose_service", { service: row.serviceName }, `the health of ${row.serviceName}`)]),
]

const renderMonitor = (title: string, row: typeof UptimeMonitorRow.Type) => ({
	title,
	notices: [
		...(row.enabled
			? []
			: [
					"The monitor is paused: nothing is checked and no incident opens. manage_uptime_monitor action=update enabled=true resumes it.",
				]),
		...(row.status === "down"
			? [`"${row.name}" is down: ${row.lastCheck?.error ?? "its last check failed"}.`]
			: []),
	],
	blocks: [
		doc.fields([
			["Name", row.name],
			["Id", row.id],
			["Kind", row.kind],
			["Target", row.target],
			["Status", row.status],
			["Interval", row.kind === "heartbeat" ? undefined : `${row.intervalSeconds}s`],
			[
				"Down after",
				row.kind === "heartbeat" ? undefined : `${row.failuresToDown} failed checks in a row`,
			],
			["Service", row.serviceName ?? undefined],
			[
				"Destinations",
				row.destinationIds.length === 0
					? "none (incidents still open in the inbox)"
					: Arr.join(row.destinationIds, ", "),
			],
			["Last check", lastCheckCell(row)],
			[
				"Recent uptime",
				row.recentChecks === 0
					? undefined
					: `${percent(row.uptimeRatio)} of ${row.recentChecks} checks`,
			],
		]),
		// The ping URL is a credential and rendered text can be relayed to chat: it stays in
		// the structured result (engineers and admins) and the monitor's page in Maple.
		...(row.kind === "heartbeat"
			? [
					doc.text(
						"Have the job ping its URL when it succeeds (GET or POST), or the URL plus `/fail` to report a failure. The ping URL and a curl line for the job's last step are in this result's structured output (`monitor.heartbeatUrl`, `pingCommand`) and on the monitor's page in Maple.",
					),
				]
			: []),
	],
	next: [
		...(row.status === "down" ? downNext(row) : []),
		doc.next("list_uptime_monitors", {}, "every monitor's status after its first checks"),
	],
})

const configParameters = {
	url: P.optionalText("http: the public http(s) URL to request"),
	method: P.optionalOneOf(UptimeHttpMethod.literals, "http: request method (default GET)"),
	expected_status: P.optionalText(
		"http: expected status, a class like `2xx` (the default) or an exact code like `204`",
	),
	max_response_ms: P.optionalNumber(
		"http: fail the check when the response takes this many milliseconds or more",
	),
	body_contains: P.optionalText("http: fail the check unless the response body contains this text"),
	host: P.optionalText("tcp: hostname or IP to connect to. dns: the name to resolve"),
	port: P.optionalNumber("tcp: port to connect to (1 to 65535)"),
	record_type: P.optionalOneOf(UptimeDnsRecordType.literals, "dns: record type to query (default A)"),
	expected: P.optionalText("dns: up when any answer equals this; omit to only require that it resolves"),
	heartbeat_interval_seconds: P.optionalNumber("heartbeat: expected seconds between pings (at least 60)"),
	cron: P.optionalText("heartbeat: cron expression of the expected pings, instead of an interval"),
	time_zone: P.optionalText("heartbeat: IANA time zone the cron expression runs in (default UTC)"),
	grace_seconds: P.optionalNumber(
		`heartbeat: how late a ping may be before the monitor goes down (0 to 86400, default ${DEFAULT_GRACE_SECONDS})`,
	),
	interval_seconds: P.optionalNumber("http/tcp/dns: seconds between checks, 30 to 3600 (default 60)"),
	failures_to_down: P.optionalNumber(
		"http/tcp/dns: failed checks in a row before the monitor is down, 1 to 10 (default 2)",
	),
	service: P.service("The `service.name` the monitor belongs to: links its failures to that service"),
} as const

const ALIASES = { ...P.SERVICE_ALIASES, hostname: "host", timezone: "time_zone" } as const

const configFields = (params: UptimeConfigFields): UptimeConfigFields => ({
	url: params.url,
	method: params.method,
	expected_status: params.expected_status,
	max_response_ms: params.max_response_ms,
	body_contains: params.body_contains,
	host: params.host,
	port: params.port,
	record_type: params.record_type,
	expected: params.expected,
	heartbeat_interval_seconds: params.heartbeat_interval_seconds,
	cron: params.cron,
	time_zone: params.time_zone,
	grace_seconds: params.grace_seconds,
})

const STATUS_ORDER = { down: 0, pending: 1, up: 2, paused: 3 } as const

export function registerUptimeMonitorTools(server: McpToolRegistrar) {
	server.define({
		name: "list_uptime_monitors",
		title: "List Uptime Monitors",
		description:
			"Every uptime monitor (http, tcp, dns checks run by Maple, and heartbeats your jobs ping) with its status, last check (status code, duration, error, trace id) and the share of its recent checks that passed. Down monitors come first. A failed http/tcp/dns check is a span in the org's traces: inspect_trace reads it.",
		parameters: Schema.Struct({
			status: P.optionalOneOf(UptimeMonitorStatus.literals, "Only monitors in this status"),
			service: P.service("Only monitors linked to this service (exact `service.name`)"),
		}),
		aliases: P.SERVICE_ALIASES,
		hints: { readOnly: true, destructive: false, idempotent: true },
		permission: "telemetry:read",
		scopeFamily: "uptime_monitors",
		phrases: ["Checking uptime monitors"],
		handler: Effect.fn("McpTool.listUptimeMonitors")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const service = yield* UptimeMonitorsService
			const monitors = yield* service
				.list(tenant.orgId)
				.pipe(Effect.mapError(toMcpUptimeError("list_uptime_monitors")))
			const canWrite = canWriteUptimeMonitors(tenant)
			const rows = Arr.map(monitors, (monitor) => toMonitorRow(monitor, canWrite))
			const serviceScoped = Arr.filter(
				rows,
				(row) => params.service === undefined || row.serviceName === params.service,
			)
			const count = (status: keyof typeof STATUS_ORDER) =>
				Arr.filter(serviceScoped, (row) => row.status === status).length
			const shown = Arr.filter(
				serviceScoped,
				(row) => params.status === undefined || row.status === params.status,
			).toSorted((a, b) => Num.subtract(STATUS_ORDER[a.status], STATUS_ORDER[b.status]))
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "result.rowCount": shown.length })
			return {
				monitors: shown,
				total: shown.length,
				counts: {
					up: count("up"),
					down: count("down"),
					pending: count("pending"),
					paused: count("paused"),
				},
				...Option.match(Option.fromUndefinedOr(params.status), {
					onNone: () => undefined,
					onSome: (status) => ({ statusFilter: status }),
				}),
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ serviceFilter: service }),
				}),
			}
		}),
		render: (output) => ({
			title: "Uptime monitors",
			scope: [
				["Status", output.statusFilter],
				["Service", output.serviceFilter],
			],
			...(output.monitors.length === 0
				? {
						empty: {
							message:
								output.statusFilter === undefined && output.serviceFilter === undefined
									? "This organization has no uptime monitors."
									: "No uptime monitor matches these filters.",
							hints: [
								"manage_uptime_monitor action=create adds one (org admins and engineers only).",
							],
						},
					}
				: undefined),
			blocks:
				output.monitors.length === 0
					? []
					: [
							doc.text(
								`${output.counts.down} down, ${output.counts.up} up, ${output.counts.pending} pending, ${output.counts.paused} paused.`,
							),
							doc.table(
								[
									"Name",
									"Kind",
									"Target",
									"Status",
									"Recent uptime",
									"Last check",
									"Error",
									"Trace",
								],
								Arr.map(output.monitors, (row) => [
									row.name,
									row.kind,
									row.target,
									row.status,
									percent(row.uptimeRatio),
									lastCheckCell(row),
									row.lastCheck?.error ?? "-",
									row.lastCheck?.traceId ?? "-",
								]),
							),
						],
			next: Arr.flatMap(
				Arr.filter(output.monitors, (row) => row.status === "down").slice(0, 3),
				downNext,
			),
		}),
	})

	server
		.family({
			name: "manage_uptime_monitor",
			title: "Manage Uptime Monitor",
			description:
				"Create, change or delete an uptime monitor: a scheduled HTTP, TCP, DNS, heartbeat or multi-step check that pages when it fails. Org admins and engineers only.",
			phrases: ["Managing an uptime monitor"],
			scopeFamily: "uptime_monitors",
		})
		.action("create", {
			description:
				"Start monitoring an endpoint. kind=http requests `url` and expects `expected_status` (default 2xx), optionally under `max_response_ms` and with `body_contains`; kind=tcp connects to `host`:`port`; kind=dns resolves `host` (`record_type`, optional `expected` answer); kind=heartbeat waits for your job to ping a URL every `heartbeat_interval_seconds` or on a `cron` schedule, plus `grace_seconds`. A monitor that goes down opens an alert incident and notifies `destination_ids`. Returns the monitor and, for a heartbeat, its ping URL and a curl line for the job.",
			parameters: Schema.Struct({
				name: P.text("A label for the monitor, unique among the org's monitors and alert rules"),
				kind: P.oneOf(UptimeMonitorKind.literals, "What the monitor checks"),
				...configParameters,
				destination_ids: P.optionalResourceIdList(
					"alertDestination",
					"Alert destinations notified when down (list_alert_destinations lists them); omit or [] to open inbox incidents without notifying anyone",
				),
			}),
			aliases: ALIASES,
			hints: { readOnly: false, destructive: false, idempotent: false, openWorld: true },
			permission: "uptime_monitors:manage",
			handler: Effect.fn("McpTool.createUptimeMonitor")(function* (params) {
				const tenant = yield* CurrentMcpTenant
				yield* refuseProbeSettingsForHeartbeat(params.kind, params)
				const service = yield* UptimeMonitorsService
				const config = yield* buildUptimeConfig(params.kind, configFields(params))
				const intervalSeconds = yield* decodeInterval(params.interval_seconds)
				const destinationIds: ReadonlyArray<AlertDestinationId> | undefined =
					yield* decodeDestinations(params.destination_ids)
				const created = yield* service
					.create(tenant.orgId, {
						name: params.name,
						kind: params.kind,
						config,
						...Option.match(Option.fromUndefinedOr(intervalSeconds), {
							onNone: () => undefined,
							onSome: (intervalSeconds) => ({ intervalSeconds }),
						}),
						...Option.match(Option.fromUndefinedOr(params.failures_to_down), {
							onNone: () => undefined,
							onSome: (failures_to_down) => ({ failuresToDown: failures_to_down }),
						}),
						...Option.match(Option.fromUndefinedOr(params.service), {
							onNone: () => undefined,
							onSome: (service) => ({ serviceName: service }),
						}),
						...Option.match(Option.fromUndefinedOr(destinationIds), {
							onNone: () => undefined,
							onSome: (destinationIds) => ({ destinationIds }),
						}),
						createdBy: tenant.userId,
					})
					.pipe(Effect.mapError(toMcpUptimeError("manage_uptime_monitor")))
				return {
					action: "created" as const,
					monitor: toMonitorRow(created, true),
					pingCommand: pingCommand(created.heartbeatUrl),
				}
			}),
			render: (output) => renderMonitor("Uptime monitor created", output.monitor),
		})
		.action("update", {
			description:
				"Change an uptime monitor: pause it (enabled=false) or resume it (enabled=true, which restarts it from pending), or change its name, target, assertions, schedule, interval, service or destinations. Fields left out keep their value; a monitor cannot change kind.",
			parameters: Schema.Struct({
				monitor: P.text("The monitor's name or id (list_uptime_monitors lists them)"),
				enabled: P.optionalFlag("false pauses the monitor, true resumes it"),
				name: P.optionalText("A new name"),
				...configParameters,
				clear_service: P.optionalFlag(
					"true unlinks the monitor from its service; not with `service`",
				),
				clear_max_response_ms: P.optionalFlag(
					"http: true removes the response time check; not with `max_response_ms`",
				),
				clear_body_contains: P.optionalFlag(
					"http: true removes the body contains check; not with `body_contains`",
				),
				clear_expected: P.optionalFlag("dns: true removes the expected answer; not with `expected`"),
				destination_ids: P.optionalResourceIdList(
					"alertDestination",
					"Replaces alert destinations notified when down; [] still opens inbox incidents without notifying anyone",
				),
			}),
			aliases: ALIASES,
			// A field this tool lacks (`steps`, say) is refused, never dropped while the rest applies.
			rejectUnknownKeys: true,
			hints: { readOnly: false, destructive: false, idempotent: true, openWorld: true },
			permission: "uptime_monitors:manage",
			handler: Effect.fn("McpTool.updateUptimeMonitor")(function* (params) {
				const tenant = yield* CurrentMcpTenant
				const service = yield* UptimeMonitorsService
				const current = yield* resolveMonitor("manage_uptime_monitor", tenant.orgId, params.monitor)
				yield* refuseProbeSettingsForHeartbeat(current.kind, params)
				if (params.clear_service === true && params.service !== undefined) {
					return yield* new McpInvalidInputError({
						message:
							"Pass service to link a service, or clear_service=true to unlink it, not both.",
						parameter: "clear_service",
					})
				}
				const serviceName = params.clear_service === true ? null : params.service
				const config = yield* updateUptimeConfig(current.config, {
					...configFields(params),
					clear_max_response_ms: params.clear_max_response_ms,
					clear_body_contains: params.clear_body_contains,
					clear_expected: params.clear_expected,
				})
				const intervalSeconds = yield* decodeInterval(params.interval_seconds)
				const destinationIds: ReadonlyArray<AlertDestinationId> | undefined =
					yield* decodeDestinations(params.destination_ids)
				const updated = yield* service
					.update(tenant.orgId, current.id, {
						...Option.match(Option.fromUndefinedOr(params.name), {
							onNone: () => undefined,
							onSome: (name) => ({ name }),
						}),
						...Option.match(Option.fromUndefinedOr(config), {
							onNone: () => undefined,
							onSome: (config) => ({ config }),
						}),
						...Option.match(Option.fromUndefinedOr(intervalSeconds), {
							onNone: () => undefined,
							onSome: (intervalSeconds) => ({ intervalSeconds }),
						}),
						...Option.match(Option.fromUndefinedOr(params.failures_to_down), {
							onNone: () => undefined,
							onSome: (failures_to_down) => ({ failuresToDown: failures_to_down }),
						}),
						...Option.match(Option.fromUndefinedOr(serviceName), {
							onNone: () => undefined,
							onSome: (serviceName) => ({ serviceName }),
						}),
						...Option.match(Option.fromUndefinedOr(params.enabled), {
							onNone: () => undefined,
							onSome: (enabled) => ({ enabled }),
						}),
						...Option.match(Option.fromUndefinedOr(destinationIds), {
							onNone: () => undefined,
							onSome: (destinationIds) => ({ destinationIds }),
						}),
						updatedBy: tenant.userId,
					})
					.pipe(Effect.mapError(toMcpUptimeError("manage_uptime_monitor")))
				return {
					action: "updated" as const,
					monitor: toMonitorRow(updated, true),
					pingCommand: pingCommand(updated.heartbeatUrl),
				}
			}),
			render: (output) => renderMonitor("Uptime monitor updated", output.monitor),
		})
		.action("delete", {
			description:
				"Delete an uptime monitor and its alert rule. Check spans already in the traces stay. Irreversible; requires confirm=true. To stop it for a while, manage_uptime_monitor action=update enabled=false instead.",
			parameters: Schema.Struct({
				monitor: P.text("The monitor's name or id"),
				confirm: P.flag("Must be true. There is no undo."),
			}),
			hints: { readOnly: false, destructive: true, idempotent: false },
			permission: "uptime_monitors:manage",
			handler: Effect.fn("McpTool.deleteUptimeMonitor")(function* (params) {
				// A member is refused before being asked to confirm, as create and update are.
				const tenant = yield* CurrentMcpTenant
				if (params.confirm !== true) {
					return yield* new McpInvalidInputError({
						message: `Deletion not confirmed. Re-call manage_uptime_monitor action=delete with confirm=true to delete "${params.monitor}", or pause it with manage_uptime_monitor action=update enabled=false.`,
						parameter: "confirm",
					})
				}
				const service = yield* UptimeMonitorsService
				const monitor = yield* resolveMonitor("manage_uptime_monitor", tenant.orgId, params.monitor)
				yield* service
					.delete(tenant.orgId, monitor.id)
					.pipe(Effect.mapError(toMcpUptimeError("manage_uptime_monitor")))
				return { deleted: true, id: monitor.id, name: monitor.name }
			}),
			render: (output) => ({
				title: "Uptime monitor deleted",
				blocks: [doc.text(`Deleted "${output.name}" (${output.id}) and its alert rule.`)],
				next: [doc.next("list_uptime_monitors", {}, "the monitors that remain")],
			}),
		})
}
