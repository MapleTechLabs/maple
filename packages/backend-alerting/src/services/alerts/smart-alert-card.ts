/**
 * The chat card of a Maple AI Alerts decision: what is wrong in the title, how far off it is, which
 * queries, routes or errors are behind it, what it did to requests, and whether a deploy came first.
 *
 * The detector sends one number and, at most, the hash of a route name. The rest is read from the
 * warehouse when the decision is sent. Every read is optional: one that fails or is slow leaves its
 * line out, and the alert still goes.
 */
import * as CH from "@maple/query-engine/ch"
import { formatWarehouseDateTime, traceEnvironmentSource } from "@maple/query-engine"
import type { AlertSeverity, OrgId } from "@maple/domain/http"
import type { SmartAlertsEvidence } from "@maple/domain/smart-alerts-shadow"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	formatSignalMetric,
	formatWindow,
	severityEmoji,
	formatSeverityLabel,
	truncate,
} from "@maple/backend-notifications/alert-formatting"
import { mapSignalUnit, type SignalUnit } from "@maple/backend-notifications/alert-signal-display"
import type { AlertCard } from "@maple/backend-notifications/delivery/alert-card"
import { alertSeriesChartId } from "@maple/backend-platform/signed-ids"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import {
	Array as Arr,
	Cause,
	DateTime,
	Duration,
	Effect,
	Match,
	Number as Num,
	Option,
	Order,
	String as Str,
} from "effect"

const MINUTE_MS = 60_000
/** Minutes the chart covers, the alert's own last. */
const SERIES_MINUTES = 30
/** How far back a deploy can still be the reason. */
const DEPLOY_MINUTES = 60
/** Far enough back that the version a deploy replaced is seen too. */
const DEPLOY_LOOKBACK_MS = Duration.toMillis(Duration.hours(24))
/** How long the reads get together, while an alert waits to be sent. */
export const SMART_ALERT_CONTEXT_TIMEOUT = Duration.seconds(3)
const MAX_CONTRIBUTORS = 3

export type SmartAlertDecision = "page" | "update" | "warn"

export interface SmartAlertCardInput {
	readonly kind: SmartAlertDecision
	readonly service: string
	/** Start of the minute the decision is about, epoch ms. */
	readonly minuteMs: number
	readonly severity: AlertSeverity
	readonly evidence: SmartAlertsEvidence | null
	/** The detector's reason in words, for a decision without a measurement. */
	readonly fallback: string
}

interface Point {
	readonly minuteMs: number
	readonly calls: number
	readonly failures: number
	readonly p90Ms: number
	readonly requests: number
	readonly requestFailures: number
	readonly requestP90Ms: number
}
interface Contributor {
	readonly name: string
	readonly blamed: number
	readonly calls: number
	readonly failures: number
	readonly slowCalls: number
	readonly p90Ms: number
	readonly usualP90Ms: number
	readonly usualCalls: number
}
interface ErrorSample {
	readonly type: string
	readonly count: number
}
interface Deploy {
	readonly commitSha: string
	readonly firstSeenMs: number
}

/** What the warehouse added; an empty list or null for anything it could not answer. */
export interface SmartAlertContext {
	readonly series: ReadonlyArray<Point>
	readonly contributors: ReadonlyArray<Contributor>
	readonly errors: ReadonlyArray<ErrorSample>
	readonly deploy: Deploy | null
}

export const NO_SMART_ALERT_CONTEXT: SmartAlertContext = {
	series: [],
	contributors: [],
	errors: [],
	deploy: null,
}

type Subject = "database" | "latency" | "errors"

/** Null for a count or a rate, which says neither that something is slow nor that it fails. */
const subjectOf = (evidence: SmartAlertsEvidence): Subject | null =>
	evidence.unit === "ratio"
		? "errors"
		: evidence.unit !== "ms"
			? null
			: /database/iu.test(evidence.signal ?? evidence.metric)
				? "database"
				: "latency"

/** A 5xx signal counts answers by status code, the others count spans marked as errors. */
const countsHttpFailures = (evidence: SmartAlertsEvidence | null): boolean =>
	evidence !== null && /5xx/iu.test(evidence.signal ?? evidence.metric)

/** One step of the service fails, inside requests that may well succeed. */
const isOperationFailure = (evidence: SmartAlertsEvidence | null): boolean =>
	evidence?.signal === "operation_errors"

/** `route #123` and `operation #123` name a target by the hash of its name; anything else is a name. */
const hashedTarget = (target: string): CH.SmartAlertTarget | null => {
	const match = /^(route|operation) #(\d+)$/u.exec(target)
	const hash = match?.[2]
	return hash === undefined ? null : { kind: match?.[1] === "route" ? "route" : "operation", hash }
}

const targetOf = (evidence: SmartAlertsEvidence): CH.SmartAlertTarget | null =>
	evidence.target === undefined ? null : hashedTarget(evidence.target)

const unitOf = (evidence: SmartAlertsEvidence): SignalUnit =>
	evidence.unit === "per_minute" ? "rpm" : evidence.unit

/** Whole numbers where the decimals say nothing: `1,031ms`, `85.5ms`, `4.2%`. */
const amount = (value: number, unit: SignalUnit): string =>
	unit === "ms" && value >= 10_000
		? `${Num.round(Num.divideUnsafe(value, 1000), 1)}s`
		: formatSignalMetric(unit === "ms" ? Num.round(value, value < 100 ? 1 : 0) : value, {
				label: "",
				unit,
			})
const count = (value: number): string => formatSignalMetric(value, { label: "", unit: "count" })
const plural = (value: number, one: string): string => `${count(value)} ${one}${value === 1 ? "" : "s"}`

/** Text from telemetry as inline code: one line, and no backtick to end the span early. */
const code = (text: string, max = 60): string =>
	`\`${truncate(Str.trim(Str.replace(/\s+/gu, " ")(Str.replaceAll("`", "'")(text))), max)}\``

/** One word of a query label: an operation, table or method, never a value. */
const IDENTIFIER = /^[a-z_][\w.-]*$/iu
/**
 * String literals and comments, both of which can hold a customer's values. A quoted name is kept.
 * The same rules as `DB_QUERY_PUBLIC_LABEL_SQL`: nothing is read after a point where databases disagree
 * on the end of a value or comment.
 */
const LITERALS =
	/("[\w.]*"|`[\w.]*`)|\b[nN]?[qQ]'.*|'[^'\\]*(?:'|\\.*|$)|"[^"\\]*(?:"|\\.*|$)|`[^`]*(?:`|$)|\$\w*\$.*|--(?:[ \t\r][^\n]*|\n|.*)|#.*|\/\*.*?(?:\*\/|\/\*.*|$)/gsu

/**
 * A query's operation and table, and nothing else. A label falls back to the span name, which some
 * drivers set to the whole statement, and a statement can hold a customer's values.
 */
export const safeQueryLabel = (label: string, unnamed = "query"): string => {
	const bare = Str.replace(LITERALS, " $1 ")(label)
	const verb = /^[\s(]*([a-z_][\w.-]*)/iu.exec(bare)?.[1]
	if (verb === undefined) return unnamed
	const table = /\b(?:from|into|update|join|table)\s+["`[]?([a-z_][\w.]*)/iu.exec(bare)?.[1]
	if (table !== undefined) return `${Str.toUpperCase(verb)} ${table}`
	const second = Str.split(/\s+/u)(Str.trim(bare))[1]
	return second !== undefined && IDENTIFIER.test(second) ? `${verb} ${second}` : verb
}

/** A route as it is, without a query string. Any other operation can be a query named by its statement. */
const safeOperationName = (name: string): string =>
	/^(?:[A-Z]+ )?\/[^\s?#]*/u.exec(name)?.[0] ?? safeQueryLabel(name, "operation")

const share = (part: number, whole: number): number => (whole === 0 ? 0 : Num.divideUnsafe(part, whole))

const median = (values: ReadonlyArray<number>): number | null =>
	Option.getOrNull(Arr.get(Arr.sort(values, Order.Number), Math.floor(Num.divideUnsafe(values.length, 2))))

/** `value` against `baseline`, only where the multiple says something. */
const multipleOf = (evidence: SmartAlertsEvidence): string | null => {
	if (evidence.baseline === undefined || evidence.baseline <= 0) return null
	const multiple = Num.divideUnsafe(evidence.value, evidence.baseline)
	return multiple < 1.2 ? null : `${count(Num.round(multiple, multiple < 10 ? 1 : 0))}x`
}

/** What an error rate is a share of: one operation's calls, or the service's requests. */
const failingOf = (evidence: SmartAlertsEvidence, context: SmartAlertContext): string => {
	if (!isOperationFailure(evidence)) return "requests"
	const name = targetName(evidence, context)
	return name === null ? "calls to one operation" : `${truncate(name, 60)} calls`
}

const titleOf = (input: SmartAlertCardInput, context: SmartAlertContext): string => {
	const { evidence, service } = input
	const problem =
		evidence === null
			? Str.uncapitalize(Str.replace(/\.$/u, "")(input.fallback))
			: Match.value(subjectOf(evidence)).pipe(
					Match.when(
						"errors",
						() => `${amount(evidence.value, "ratio")} of ${failingOf(evidence, context)} failing`,
					),
					Match.when(null, () =>
						evidence.signal === "went_silent"
							? `no requests for ${plural(evidence.windowMinutes ?? 1, "minute")}`
							: `${evidence.metric} at ${amount(evidence.value, unitOf(evidence))}`,
					),
					Match.whenOr("database", "latency", (subject) => {
						const what = subject === "database" ? "database" : "requests"
						const multiple = multipleOf(evidence)
						return multiple === null
							? `${what} slow at ${amount(evidence.value, "ms")}`
							: `${what} ${multiple} slower than usual`
					}),
					Match.exhaustive,
				)
	const update = input.kind === "update" ? "Update: " : ""
	return `${severityEmoji(input.severity)} ${update}${service}: ${problem}`
}

/** The target by name once the warehouse resolved its hash; an unresolved hash is never shown. */
const targetName = (evidence: SmartAlertsEvidence, context: SmartAlertContext): string | null =>
	evidence.target === undefined
		? null
		: hashedTarget(evidence.target) === null
			? safeOperationName(evidence.target)
			: Option.getOrNull(
					Option.map(
						Arr.findFirst(context.contributors, (row) => row.blamed === 1),
						(row) => safeOperationName(row.name),
					),
				)

const summaryOf = (input: SmartAlertCardInput, context: SmartAlertContext): string => {
	const { evidence } = input
	if (evidence === null) return `**${input.fallback}**`
	const unit = unitOf(evidence)
	const value = `**${amount(evidence.value, unit)}**`
	const target = targetName(evidence, context)
	const on = target === null ? "" : ` on ${code(target, 100)}`
	const change =
		evidence.baseline === undefined ? value : `${value}, usually ${amount(evidence.baseline, unit)}`
	const over = [
		...(evidence.windowMinutes === undefined ? [] : [`over ${formatWindow(evidence.windowMinutes)}`]),
		...(evidence.sampleCount === undefined
			? []
			: [
					`across ${plural(evidence.sampleCount, subjectOf(evidence) === "database" || isOperationFailure(evidence) ? "call" : "request")}`,
				]),
	]
	const measuredOver = over.length === 0 ? "" : ` Measured ${Arr.join(over, " ")}.`
	return `${Str.capitalize(evidence.metric)}${on} is ${change}.${measuredOver}`
}

type Field = AlertCard["fields"][number]

/** Before and after for the service's requests, leaving out what the alert itself already says. */
const requestFields = (input: SmartAlertCardInput, context: SmartAlertContext): ReadonlyArray<Field> => {
	const subject = input.evidence === null ? null : subjectOf(input.evidence)
	const last = Arr.last(Arr.filter(context.series, (point) => point.minuteMs === input.minuteMs))
	// The minutes right before the alert may already be part of the problem.
	const before = Arr.filter(
		context.series,
		(point) =>
			point.requests > 0 && point.minuteMs < Num.subtract(input.minuteMs, Num.multiply(5, MINUTE_MS)),
	)
	if (Option.isNone(last) || last.value.requests === 0 || before.length < 5) return []
	const now = last.value
	const change = (from: string, to: string) => (from === to ? `${to}, no change` : `${from} → **${to}**`)
	const usualP90 = median(Arr.map(before, (point) => point.requestP90Ms)) ?? 0
	const usualRequests = median(Arr.map(before, (point) => point.requests)) ?? 0
	const usualFailures = share(
		Num.sumAll(Arr.map(before, (point) => point.requestFailures)),
		Num.sumAll(Arr.map(before, (point) => point.requests)),
	)
	return [
		...(subject === "latency"
			? []
			: [
					{
						label: "Request p90",
						value: change(amount(usualP90, "ms"), amount(now.requestP90Ms, "ms")),
					},
				]),
		// Requests can still succeed while one of their steps fails.
		...(subject === "errors" && !isOperationFailure(input.evidence)
			? []
			: [
					{
						label: "Request errors",
						value: change(
							amount(usualFailures, "ratio"),
							amount(share(now.requestFailures, now.requests), "ratio"),
						),
					},
				]),
		...(subject === "database"
			? []
			: [{ label: "Requests per minute", value: change(count(usualRequests), count(now.requests)) }]),
	]
}

const list = (rows: ReadonlyArray<string>): string =>
	Arr.join(
		Arr.map(rows, (row) => `• ${row}`),
		"\n",
	)

const contributorField = (
	subject: Subject,
	evidence: SmartAlertsEvidence | null,
	context: SmartAlertContext,
): ReadonlyArray<Field> => {
	if (context.contributors.length === 0) return []
	const isDatabase = subject === "database"
	const rows = Arr.map(context.contributors, (row) => {
		const name = code(isDatabase ? safeQueryLabel(row.name) : safeOperationName(row.name))
		if (subject === "errors") return `${name} **${count(row.failures)}** of ${count(row.calls)} failed`
		const usual = row.usualCalls === 0 ? "" : `, usually ${amount(row.usualP90Ms, "ms")}`
		return `${name} **${amount(row.p90Ms, "ms")}**${usual} · ${plural(row.calls, "call")}`
	})
	return [
		{
			label: isDatabase
				? "Slowest queries"
				: subject === "errors"
					? isOperationFailure(evidence)
						? "Failing operations"
						: "Failing routes"
					: "Slowest routes",
			value: list(rows),
			wide: true,
		},
	]
}

/** By type alone: an error's message can quote the statement or the values that failed. */
const errorField = (context: SmartAlertContext): ReadonlyArray<Field> => {
	const { errors } = context
	return errors.length === 0
		? []
		: [
				{
					label: "Top errors",
					value: list(Arr.map(errors, (row) => `**${count(row.count)}x** ${code(row.type, 100)}`)),
					wide: true,
				},
			]
}

const deployField = (input: SmartAlertCardInput, context: SmartAlertContext): ReadonlyArray<Field> => {
	if (context.deploy === null) return []
	const minutes = Num.round(
		Num.divideUnsafe(Num.subtract(input.minuteMs, context.deploy.firstSeenMs), MINUTE_MS),
		0,
	)
	const when = minutes <= 0 ? "in the same minute" : `${plural(minutes, "minute")} before this`
	return [
		{
			label: "Recent deploy",
			value: `${code(Str.slice(0, 7)(context.deploy.commitSha))} went live ${when}`,
			wide: true,
		},
	]
}

const linksOf = (input: SmartAlertCardInput, appBaseUrl: string): AlertCard["links"] => {
	const subject = input.evidence === null ? null : subjectOf(input.evidence)
	const window = Num.max(input.evidence?.windowMinutes ?? 1, 5)
	const range = {
		services: `["${Str.replace(/["\\]/gu, "\\$&")(input.service)}"]`,
		deploymentEnvs: `["production"]`,
		startTime: formatWarehouseDateTime(Num.subtract(input.minuteMs, Num.multiply(window, MINUTE_MS))),
		endTime: formatWarehouseDateTime(Num.sum(input.minuteMs, Num.multiply(2, MINUTE_MS))),
	}
	const traces = new URLSearchParams({
		...range,
		rootOnly: "false",
		// A 5xx answer counts by its status code: not every service marks its span as an error too.
		...(subject !== "errors"
			? undefined
			: countsHttpFailures(input.evidence)
				? { attributeFilters: `[{"key":"http.status_code","value":"500","matchMode":"gte"}]` }
				: { hasError: "true" }),
		...(subject === "database" || subject === "latency"
			? { sortBy: "durationMs", sortDir: "desc" }
			: undefined),
	})
	return [
		{
			label: subject === "errors" ? "Error traces" : subject === null ? "Traces" : "Slowest traces",
			url: `${appBaseUrl}/traces?${traces.toString()}`,
		},
		{ label: "Logs", url: `${appBaseUrl}/logs?${new URLSearchParams(range).toString()}` },
	]
}

export interface SmartAlertCardOptions {
	readonly appBaseUrl: string
	/** Signs the chart's URL; without it the card has no chart. */
	readonly hmacKey: string | null
}

export const buildSmartAlertCard = (
	input: SmartAlertCardInput,
	context: SmartAlertContext,
	options: SmartAlertCardOptions,
): AlertCard => {
	const subject = input.evidence === null ? null : subjectOf(input.evidence)
	return {
		title: titleOf(input, context),
		summary: summaryOf(input, context),
		fields: [
			{ label: "Severity", value: formatSeverityLabel(input.severity) },
			// Slack cuts a title at 150 characters, so a long name is given whole here.
			...(input.service.length > 100
				? [{ label: "Service", value: code(input.service, 250), wide: true }]
				: []),
			...requestFields(input, context),
			...(subject === null ? [] : contributorField(subject, input.evidence, context)),
			...errorField(context),
			...deployField(input, context),
		],
		links: linksOf(input, options.appBaseUrl),
		imageUrl: smartAlertChartUrl(input, context, options),
		atMs: input.minuteMs,
	}
}

/** A chart point: shares as percent, to three digits because the points travel in the chart's URL. */
const chartPoint = (value: number, unit: SignalUnit): number =>
	Number((unit === "ratio" ? Num.multiply(value, 100) : value).toPrecision(3))

/**
 * The measured signal as a chart, or null without enough of it. A one-minute measurement is the
 * last point exactly, so the picture never disagrees with the sentence above it.
 */
const smartAlertChartUrl = (
	input: SmartAlertCardInput,
	context: SmartAlertContext,
	options: SmartAlertCardOptions,
): string | null => {
	const { evidence } = input
	if (evidence === null || options.hmacKey === null) return null
	// The minutes are read as shares and durations, so a plain count has no line to compare with.
	if (evidence.unit !== "ms" && evidence.unit !== "ratio") return null
	const unit = unitOf(evidence)
	const isErrors = subjectOf(evidence) === "errors"
	const byMinute = new Map(Arr.map(context.series, (point) => [point.minuteMs, point]))
	const startMs = Num.subtract(input.minuteMs, Num.multiply(Num.decrement(SERIES_MINUTES), MINUTE_MS))
	const values = Arr.makeBy(SERIES_MINUTES, (index) => {
		const minuteMs = Num.sum(startMs, Num.multiply(index, MINUTE_MS))
		if (minuteMs === input.minuteMs && evidence.windowMinutes === 1)
			return chartPoint(evidence.value, unit)
		const point = byMinute.get(minuteMs)
		if (point === undefined || point.calls === 0) return null
		return chartPoint(isErrors ? share(point.failures, point.calls) : point.p90Ms, unit)
	})
	if (Arr.filter(values, (value) => value !== null).length < 5) return null
	const target = targetName(evidence, context)
	const id = alertSeriesChartId(
		{
			title: Str.slice(0, 80)(`${Str.capitalize(evidence.metric)} · ${target ?? input.service}`),
			unit: mapSignalUnit(unit),
			startMs,
			values,
			usual: evidence.baseline === undefined ? null : chartPoint(evidence.baseline, unit),
		},
		options.hmacKey,
	)
	return new URL(`/alerts/chart/${encodeURIComponent(id)}.png`, options.appBaseUrl).toString()
}

/** The two warehouse methods these reads use, so a test can hand in a stub the compiler checks. */
export type SmartAlertContextWarehouse = Pick<
	WarehouseQueryServiceApi,
	"compiledQuery" | "compiledQueryWithCapabilities"
>

/** A read that failed leaves its line off the card, and says so in the log. */
const orMissing = <A, B, E, R>(read: string, missing: B, effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.timeout(SMART_ALERT_CONTEXT_TIMEOUT),
		Effect.catchCause((cause): Effect.Effect<B> =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logWarning("Maple AI Alerts context read failed; sending without it").pipe(
						Effect.annotateLogs({
							"maple.smart_alerts.read": read,
							error: summarizeCause(cause),
						}),
						Effect.as(missing),
					),
		),
	)

/** Reads everything {@link buildSmartAlertCard} can show about a decision. Never fails. */
export const loadSmartAlertContext = Effect.fn("SmartAlerts.context")(function* (
	warehouse: SmartAlertContextWarehouse,
	orgId: OrgId,
	input: Pick<SmartAlertCardInput, "service" | "minuteMs" | "evidence">,
) {
	yield* Effect.annotateCurrentSpan({ orgId })
	const { evidence, minuteMs, service } = input
	if (evidence === null) return NO_SMART_ALERT_CONTEXT
	const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
	const subject = subjectOf(evidence)
	const endMs = Num.sum(minuteMs, MINUTE_MS)
	const alertFromMs = Num.subtract(endMs, Num.multiply(evidence.windowMinutes ?? 1, MINUTE_MS))
	// Without a usual level, half of what was measured still tells the slow calls from the rest.
	const slowMs =
		evidence.baseline !== undefined && evidence.baseline > 0
			? evidence.baseline
			: Num.divideUnsafe(evidence.value, 2)
	const target = targetOf(evidence)
	const opts = {
		subject:
			subject === "database" ? "database" : isOperationFailure(evidence) ? "operations" : "requests",
		failures: countsHttpFailures(evidence) ? "http" : "span",
		...(target === null ? undefined : { target }),
	} as const
	const window = {
		orgId,
		serviceName: service,
		startTime: formatWarehouseDateTime(Num.subtract(endMs, Num.multiply(SERIES_MINUTES, MINUTE_MS))),
		endTime: formatWarehouseDateTime(endMs),
	}

	const series = warehouse
		.compiledQueryWithCapabilities(
			tenant,
			(capabilities) =>
				CH.compile(
					CH.smartAlertSeriesQuery({ ...opts, environment: traceEnvironmentSource(capabilities) }),
					window,
					{ rowSchema: CH.smartAlertSeriesRowSchema },
				),
			{ profile: "list", context: "smartAlertSeries" },
		)
		.pipe(
			Effect.map(
				Arr.map(({ minute, ...point }): Point => ({
					...point,
					minuteMs: DateTime.toEpochMillis(minute),
				})),
			),
		)
	const contributors =
		subject === null
			? Effect.succeed([])
			: warehouse.compiledQueryWithCapabilities(
					tenant,
					(capabilities) =>
						CH.compile(
							CH.smartAlertContributorsQuery({
								...opts,
								environment: traceEnvironmentSource(capabilities),
								rankBy: subject === "errors" ? "failing" : "slow",
								limit: MAX_CONTRIBUTORS,
							}),
							{
								...window,
								alertFrom: formatWarehouseDateTime(alertFromMs),
								slowNs: Num.multiply(slowMs, 1_000_000),
							},
							{ rowSchema: CH.smartAlertContributorsRowSchema },
						),
					{ profile: "list", context: "smartAlertContributors" },
				)
	const errors =
		subject !== "errors"
			? Effect.succeed([])
			: warehouse
					.compiledQuery(
						tenant,
						CH.compile(
							CH.errorIssuesQuery({
								services: [service],
								deploymentEnvs: ["production"],
								limit: MAX_CONTRIBUTORS,
							}),
							{ ...window, startTime: formatWarehouseDateTime(alertFromMs) },
						),
						{ profile: "list", context: "smartAlertErrors" },
					)
					.pipe(
						Effect.map(
							// Without an exception type an error is known only by its message, which stays out.
							Arr.flatMap((row): ReadonlyArray<ErrorSample> =>
								row.exceptionType === ""
									? []
									: [{ type: row.exceptionType, count: Number(row.count) }],
							),
						),
					)
	const deploy = warehouse
		.compiledQuery(
			tenant,
			CH.compile(
				CH.serviceDeploymentsQuery({
					serviceName: service,
					environments: ["production"],
					minutePrecision: false,
					limit: 5,
				}),
				{ ...window, startTime: formatWarehouseDateTime(Num.subtract(endMs, DEPLOY_LOOKBACK_MS)) },
				{ rowSchema: CH.serviceDeploymentsRowSchema },
			),
			{ profile: "list", context: "smartAlertDeploys" },
		)
		.pipe(
			Effect.map((rows): Deploy | null => {
				// Newest first. A version with nothing before it is a service's first, or all the window holds.
				const latest = rows[0]
				if (latest === undefined || rows.length < 2) return null
				const firstSeenMs = DateTime.toEpochMillis(latest.firstSeen)
				return Num.subtract(minuteMs, firstSeenMs) > Num.multiply(DEPLOY_MINUTES, MINUTE_MS)
					? null
					: { commitSha: latest.commitSha, firstSeenMs }
			}),
		)

	return yield* Effect.all(
		{
			series: orMissing("series", NO_SMART_ALERT_CONTEXT.series, series),
			contributors: orMissing("contributors", NO_SMART_ALERT_CONTEXT.contributors, contributors),
			errors: orMissing("errors", NO_SMART_ALERT_CONTEXT.errors, errors),
			deploy: orMissing("deploy", null, deploy),
		},
		{ concurrency: "unbounded" },
	) satisfies Effect.Effect<SmartAlertContext>
})
