/** Pieces the uptime monitor MCP tools share: rows, target summaries, config building, errors. */
import { DateTime, Number as Num, Effect, Option, Schema, Array as Arr, Record as Rec } from "effect"
import type { UptimeMonitorRow } from "@maple/domain/mcp-outputs"
import { scopeAllows, UPTIME_DEFAULT_TIMEOUT_MS } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { UPTIME_MONITOR_OVERAGE_LABEL } from "@maple/domain/billing"
import type { UptimeMonitorKind } from "@maple/primitives"
import {
	UptimeMonitorConfig,
	type UptimeAssertion,
	type UptimeHttpMethod,
	type UptimeDnsRecordType,
	type UptimeRecentCheck,
} from "@maple/domain/uptime"
import { redactUrlSecrets } from "@maple/domain/url-redaction"
import type { UptimeMonitorRecord } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import { McpInvalidInputError, McpQueryError, McpUnavailableError } from "../tools/types"

export const DEFAULT_GRACE_SECONDS = 300
export const DEFAULT_HEARTBEAT_TIMEZONE = "UTC"

const iso = (ms: number | null) => (ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms)))

const seconds = (value: number): string =>
	value === 0
		? "0s"
		: Num.remainder(value, 3600) === 0
			? `${Num.divideUnsafe(value, 3600)}h`
			: Num.remainder(value, 60) === 0
				? `${Num.divideUnsafe(value, 60)}m`
				: `${value}s`

/** What a monitor checks, in one line. Userinfo and query secrets never leave the URL. */
export const targetSummary = (config: UptimeMonitorConfig): string => {
	switch (config._tag) {
		case "http":
			return `${config.method} ${redactUrlSecrets(config.url)}`
		case "tcp":
			return `${config.host}:${config.port}`
		case "dns":
			return `${config.recordType} ${config.hostname}${config.expected === undefined ? "" : ` = ${config.expected}`}`
		case "multistep": {
			const first = config.steps[0]
			const count = `${config.steps.length} ${config.steps.length === 1 ? "step" : "steps"}`
			return first === undefined
				? count
				: `${count}, from ${first.method} ${redactUrlSecrets(first.url)}`
		}
		case "heartbeat": {
			const schedule =
				config.schedule._tag === "interval"
					? `ping every ${seconds(config.schedule.seconds)}`
					: `ping on cron "${config.schedule.expression}" (${config.schedule.timezone})`
			return `${schedule}, ${seconds(config.graceSeconds)} grace`
		}
	}
}

/** Share of recent checks that passed; null before the first one. */
export const uptimeRatio = (recent: ReadonlyArray<UptimeRecentCheck>): number | null =>
	recent.length === 0
		? null
		: Num.divideUnsafe(Arr.filter(recent, (check) => check.ok).length, recent.length)

/**
 * Whether the caller may change monitors, as the REST route judges it: the permission, a credential
 * that is not read-only, and for a scoped key the `uptime_monitors` write scope.
 */
export const canWriteUptimeMonitors = (tenant: {
	readonly permissions: Policy.Grants
	readonly readOnly?: true
	readonly scopes?: ReadonlyArray<string> | undefined
}): boolean =>
	Policy.can(tenant.permissions, "uptime_monitors:manage") &&
	tenant.readOnly !== true &&
	scopeAllows(tenant.scopes, { family: "uptime_monitors", access: "write" })

/** `canWrite`: the ping URL is a credential, so only callers who may change monitors see it. */
export const toMonitorRow = (
	monitor: UptimeMonitorRecord,
	canWrite: boolean,
): typeof UptimeMonitorRow.Type => ({
	id: monitor.id,
	name: monitor.name,
	kind: monitor.kind,
	target: targetSummary(monitor.config),
	status: monitor.state.status,
	enabled: monitor.enabled,
	serviceName: monitor.serviceName,
	intervalSeconds: monitor.intervalSeconds,
	failuresToDown: monitor.failuresToDown,
	statusChangedAt: iso(monitor.state.statusChangedAt),
	lastCheck:
		monitor.state.lastCheck === null
			? null
			: {
					at: DateTime.formatIso(DateTime.makeUnsafe(monitor.state.lastCheck.at)),
					ok: monitor.state.lastCheck.ok,
					statusCode: monitor.state.lastCheck.statusCode,
					durationMs: monitor.state.lastCheck.durationMs,
					error: monitor.state.lastCheck.error,
					traceId: monitor.state.lastCheck.traceId,
				},
	uptimeRatio: uptimeRatio(monitor.state.recent),
	recentChecks: monitor.state.recent.length,
	lastPingAt: iso(monitor.state.lastPingAt),
	heartbeatUrl: canWrite ? monitor.heartbeatUrl : null,
	destinationIds: [...monitor.destinationIds],
})

/** A line the heartbeat job runs last: fails quietly, retries, never hangs the job. */
export const pingCommand = (heartbeatUrl: string | null): string | null =>
	heartbeatUrl === null ? null : `curl -fsS -m 10 --retry 3 ${heartbeatUrl}`

export const limitReachedMessage = (limit: number): string =>
	limit === 0
		? "This organization's plan doesn't include uptime monitors. An admin can upgrade the plan in Settings → Billing."
		: `This organization has used its ${limit} included uptime monitors. Delete one with manage_uptime_monitor action=delete, or an admin can add a card in Settings → Billing to pay ${UPTIME_MONITOR_OVERAGE_LABEL} a month for each one past ${limit}.`

type UptimeServiceError =
	| { readonly _tag: "@maple/http/errors/UptimeMonitorValidationError"; readonly message: string }
	| { readonly _tag: "@maple/http/errors/UptimeMonitorPersistenceError"; readonly message: string }
	| { readonly _tag: "@maple/http/errors/UptimeMonitorNotFoundError"; readonly message: string }
	| {
			readonly _tag: "@maple/http/errors/UptimeMonitorLimitReachedError"
			readonly message: string
			readonly limit: number
	  }

/** The service's failures as the model reads them: bad input to fix, a plan limit, or an outage. */
export const toMcpUptimeError = (tool: string) => (error: UptimeServiceError) => {
	switch (error._tag) {
		case "@maple/http/errors/UptimeMonitorValidationError":
			return new McpInvalidInputError({ message: error.message })
		case "@maple/http/errors/UptimeMonitorNotFoundError":
			return new McpInvalidInputError({
				message: "No such uptime monitor. list_uptime_monitors lists them.",
				parameter: "monitor",
			})
		case "@maple/http/errors/UptimeMonitorLimitReachedError":
			return new McpUnavailableError({
				message: limitReachedMessage(error.limit),
				capability: "uptime_monitor_allowance",
			})
		case "@maple/http/errors/UptimeMonitorPersistenceError":
			return new McpQueryError({ message: error.message, pipeName: tool, cause: error })
	}
}

export interface UptimeConfigFields {
	readonly url?: string | undefined
	readonly method?: UptimeHttpMethod | undefined
	readonly expected_status?: string | undefined
	readonly max_response_ms?: number | undefined
	readonly body_contains?: string | undefined
	readonly host?: string | undefined
	readonly port?: number | undefined
	readonly record_type?: UptimeDnsRecordType | undefined
	readonly expected?: string | undefined
	readonly heartbeat_interval_seconds?: number | undefined
	readonly cron?: string | undefined
	readonly time_zone?: string | undefined
	readonly grace_seconds?: number | undefined
	/** Update only: drop the matching check or expected answer. */
	readonly clear_max_response_ms?: boolean | undefined
	readonly clear_body_contains?: boolean | undefined
	readonly clear_expected?: boolean | undefined
}

const FIELD_KINDS: ReadonlyArray<readonly [keyof UptimeConfigFields, ReadonlyArray<UptimeMonitorKind>]> = [
	["url", ["http"]],
	["method", ["http"]],
	["expected_status", ["http"]],
	["max_response_ms", ["http"]],
	["body_contains", ["http"]],
	["host", ["tcp", "dns"]],
	["port", ["tcp"]],
	["record_type", ["dns"]],
	["expected", ["dns"]],
	["heartbeat_interval_seconds", ["heartbeat"]],
	["cron", ["heartbeat"]],
	["time_zone", ["heartbeat"]],
	["grace_seconds", ["heartbeat"]],
	["clear_max_response_ms", ["http"]],
	["clear_body_contains", ["http"]],
	["clear_expected", ["dns"]],
]

const CLEAR_PAIRS: ReadonlyArray<readonly [keyof UptimeConfigFields, keyof UptimeConfigFields]> = [
	["clear_max_response_ms", "max_response_ms"],
	["clear_body_contains", "body_contains"],
	["clear_expected", "expected"],
]

/** A clear flag and the value it clears cannot both be set. */
const rejectClearConflicts = (fields: UptimeConfigFields) => {
	const conflict = Arr.findFirst(
		CLEAR_PAIRS,
		([clear, field]) => fields[clear] === true && fields[field] !== undefined,
	)
	return Option.match(conflict, {
		onNone: () => Effect.void,
		onSome: ([clear, field]) =>
			invalid(`Pass ${field} to set it, or ${clear}=true to remove it, not both.`, clear),
	})
}

const isLatency = (assertion: UptimeAssertion) => assertion._tag === "latency"
const isBodyContains = (assertion: UptimeAssertion) =>
	assertion._tag === "body" && assertion.op === "contains"

const invalid = (message: string, parameter?: string) =>
	Effect.fail(
		new McpInvalidInputError({
			message,
			...Option.match(Option.fromUndefinedOr(parameter), {
				onNone: () => undefined,
				onSome: (parameter) => ({ parameter }),
			}),
		}),
	)

/** A field for another kind is a mistake to name, not to drop: the model meant something by it. */
const rejectMisplaced = (kind: UptimeMonitorKind, fields: UptimeConfigFields) => {
	const misplaced = Arr.findFirst(
		FIELD_KINDS,
		([field, kinds]) => fields[field] !== undefined && !kinds.includes(kind),
	)
	return Option.match(misplaced, {
		onNone: () => Effect.void,
		onSome: ([field, kinds]) =>
			invalid(`${field} applies to ${Arr.join(kinds, " and ")} monitors, not ${kind}.`, field),
	})
}

const decodeConfig = (kind: UptimeMonitorKind, raw: unknown) =>
	Schema.decodeUnknownEffect(UptimeMonitorConfig)(raw).pipe(
		Effect.mapError(
			(error) => new McpInvalidInputError({ message: `Invalid ${kind} check: ${error.message}` }),
		),
	)

/** Replaces every assertion `matches` finds with one `next`; unchanged when `next` is absent. */
const withAssertion = (
	assertions: ReadonlyArray<UptimeAssertion>,
	next: UptimeAssertion | undefined,
	matches: (assertion: UptimeAssertion) => boolean,
): ReadonlyArray<UptimeAssertion> => {
	if (next === undefined) return assertions
	const kept = Arr.filter(assertions, (assertion) => !matches(assertion))
	return Option.match(
		Arr.findFirstIndex(assertions, (assertion) => matches(assertion)),
		{
			onNone: () => [...kept, next],
			onSome: (at) => [...kept.slice(0, at), next, ...kept.slice(at)],
		},
	)
}

const httpAssertions = (current: ReadonlyArray<UptimeAssertion>, fields: UptimeConfigFields) =>
	Arr.filter(
		withAssertion(
			withAssertion(
				withAssertion(
					current,
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(fields.expected_status), (expected_status) => ({
							_tag: "status",
							op: "is",
							value: expected_status,
						})),
					),
					// An expected status replaces every status rule, so `is_not 5xx` cannot contradict it.
					(assertion) => assertion._tag === "status",
				),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(fields.max_response_ms), (max_response_ms) => ({
						_tag: "latency",
						underMs: max_response_ms,
					})),
				),
				isLatency,
			),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(fields.body_contains), (body_contains) => ({
					_tag: "body",
					op: "contains",
					value: body_contains,
				})),
			),
			isBodyContains,
		),
		(assertion) =>
			!(fields.clear_max_response_ms === true && isLatency(assertion)) &&
			!(fields.clear_body_contains === true && isBodyContains(assertion)),
	)

type HeartbeatScheduleInput =
	| { readonly _tag: "interval"; readonly seconds: number }
	| { readonly _tag: "cron"; readonly expression: string; readonly timezone: string }

const heartbeatSchedule = (
	fields: UptimeConfigFields,
	timezone: string,
): Effect.Effect<HeartbeatScheduleInput | undefined, McpInvalidInputError> => {
	if (fields.heartbeat_interval_seconds !== undefined && fields.cron !== undefined) {
		return invalid("Pass heartbeat_interval_seconds or cron, not both.", "cron")
	}
	if (fields.heartbeat_interval_seconds !== undefined) {
		if (fields.time_zone !== undefined) {
			return invalid(
				"time_zone applies to a cron schedule; this heartbeat runs on an interval.",
				"time_zone",
			)
		}
		return Effect.succeed({ _tag: "interval", seconds: fields.heartbeat_interval_seconds })
	}
	return Effect.succeed(
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(fields.cron), (cron) => ({
				_tag: "cron",
				expression: cron,
				timezone,
			})),
		),
	)
}

/** A new monitor's config from the tool's flat parameters, with the same defaults as the API. */
export const buildUptimeConfig = Effect.fnUntraced(function* (
	kind: UptimeMonitorKind,
	fields: UptimeConfigFields,
) {
	// Before the field checks, so a multi-step create always gets the REST guidance.
	if (kind === "multistep") {
		return yield* invalid(
			"A multi-step check's steps are set through the REST API: POST /v2/uptime_monitors to create one, PATCH /v2/uptime_monitors/{id} to change them.",
			"kind",
		)
	}
	yield* rejectMisplaced(kind, fields)
	switch (kind) {
		case "http": {
			if (fields.url === undefined) return yield* invalid("An http monitor needs a url.", "url")
			return yield* decodeConfig(kind, {
				_tag: "http",
				url: fields.url,
				method: fields.method ?? "GET",
				headers: {},
				assertions: httpAssertions(
					[{ _tag: "status", op: "is", value: fields.expected_status ?? "2xx" }],
					fields,
				),
				timeoutMs: UPTIME_DEFAULT_TIMEOUT_MS,
			})
		}
		case "tcp": {
			if (fields.host === undefined) return yield* invalid("A tcp monitor needs a host.", "host")
			if (fields.port === undefined) return yield* invalid("A tcp monitor needs a port.", "port")
			return yield* decodeConfig(kind, {
				_tag: "tcp",
				host: fields.host,
				port: fields.port,
				timeoutMs: UPTIME_DEFAULT_TIMEOUT_MS,
			})
		}
		case "dns": {
			if (fields.host === undefined) {
				return yield* invalid("A dns monitor needs a host to resolve.", "host")
			}
			return yield* decodeConfig(kind, {
				_tag: "dns",
				hostname: fields.host,
				recordType: fields.record_type ?? "A",
				...Option.match(Option.fromUndefinedOr(fields.expected), {
					onNone: () => undefined,
					onSome: (expected) => ({ expected }),
				}),
				timeoutMs: UPTIME_DEFAULT_TIMEOUT_MS,
			})
		}
		case "heartbeat": {
			const schedule = yield* heartbeatSchedule(fields, fields.time_zone ?? DEFAULT_HEARTBEAT_TIMEZONE)
			if (schedule === undefined) {
				return yield* invalid(
					"A heartbeat monitor needs heartbeat_interval_seconds (at least 60) or a cron expression.",
					"heartbeat_interval_seconds",
				)
			}
			return yield* decodeConfig(kind, {
				_tag: "heartbeat",
				schedule,
				graceSeconds: fields.grace_seconds ?? DEFAULT_GRACE_SECONDS,
			})
		}
	}
})

const omitExpected = (config: UptimeMonitorConfig): UptimeMonitorConfig => {
	if (config._tag !== "dns") return config
	const { expected: _expected, ...rest } = config
	return rest
}

/** `https://api.acme.dev` from a URL; the raw string when it does not parse, so it never matches. */
const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : url)

/** An existing config with the given fields changed; undefined when none was given. */
export const updateUptimeConfig = Effect.fnUntraced(function* (
	current: UptimeMonitorConfig,
	fields: UptimeConfigFields,
) {
	const changesConfig = Arr.some(FIELD_KINDS, ([field]) => fields[field] !== undefined)
	// Before the field checks, so a multi-step edit always gets the REST guidance.
	if (current._tag === "multistep" && changesConfig) {
		return yield* invalid(
			"A multi-step check's steps change through the REST API (PATCH /v2/uptime_monitors/{id}); only its name, interval, service and destinations change here.",
			"url",
		)
	}
	yield* rejectMisplaced(current._tag, fields)
	yield* rejectClearConflicts(fields)
	if (!changesConfig) return undefined
	switch (current._tag) {
		case "http":
			// Stored header values (an Authorization, say) must not follow the check to another host.
			if (
				fields.url !== undefined &&
				Rec.keys(current.headers).length > 0 &&
				originOf(fields.url) !== originOf(current.url)
			) {
				return yield* invalid(
					"This check sends custom headers, so its URL can only move to another origin from the dashboard, where the header values are re-entered.",
					"url",
				)
			}
			return yield* decodeConfig(current._tag, {
				...current,
				...Option.match(Option.fromUndefinedOr(fields.url), {
					onNone: () => undefined,
					onSome: (url) => ({ url }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.method), {
					onNone: () => undefined,
					onSome: (method) => ({ method }),
				}),
				assertions: httpAssertions(current.assertions, fields),
			})
		case "tcp":
			return yield* decodeConfig(current._tag, {
				...current,
				...Option.match(Option.fromUndefinedOr(fields.host), {
					onNone: () => undefined,
					onSome: (host) => ({ host }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.port), {
					onNone: () => undefined,
					onSome: (port) => ({ port }),
				}),
			})
		case "dns":
			return yield* decodeConfig(current._tag, {
				...current,
				...Option.match(Option.fromUndefinedOr(fields.host), {
					onNone: () => undefined,
					onSome: (host) => ({ hostname: host }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.record_type), {
					onNone: () => undefined,
					onSome: (record_type) => ({ recordType: record_type }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.expected), {
					onNone: () => undefined,
					onSome: (expected) => ({ expected }),
				}),
			}).pipe(Effect.map((config) => (fields.clear_expected === true ? omitExpected(config) : config)))
		case "multistep":
			return undefined
		case "heartbeat": {
			const currentZone =
				current.schedule._tag === "cron" ? current.schedule.timezone : DEFAULT_HEARTBEAT_TIMEZONE
			const timezone = fields.time_zone ?? currentZone
			const next = yield* heartbeatSchedule(fields, timezone)
			if (next === undefined && fields.time_zone !== undefined && current.schedule._tag !== "cron") {
				return yield* invalid(
					"time_zone applies to a cron schedule; this heartbeat runs on an interval.",
					"time_zone",
				)
			}
			const schedule =
				next ??
				(current.schedule._tag === "cron" ? { ...current.schedule, timezone } : current.schedule)
			return yield* decodeConfig(current._tag, {
				...current,
				schedule,
				...Option.match(Option.fromUndefinedOr(fields.grace_seconds), {
					onNone: () => undefined,
					onSome: (grace_seconds) => ({ graceSeconds: grace_seconds }),
				}),
			})
		}
	}
})
