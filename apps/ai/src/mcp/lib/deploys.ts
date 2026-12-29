import { Number as Num, Array as Arr, Clock, DateTime, Effect, Option, Order, String as Str } from "effect"
import { CH } from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import { parseWarehouseDateTime, warehouseDateTime, type WarehouseDateTime } from "@maple/query-engine"
import { McpInvalidInputError, McpNotReadyError } from "../tools/types"
import { warehouseToMcpHandlers } from "./map-warehouse-error"
import { withTenantExecutor } from "./query-warehouse"

const HOUR_MS = 3_600_000
const DEPLOY_LOOKBACK_MS = Num.multiply(Num.multiply(14, 24), HOUR_MS)
/** A version first seen this close to the lookback start was already running before it. */
const LOOKBACK_EDGE_MS = HOUR_MS
/** How long after a deploy before its after window holds enough to compare. */
const MIN_AFTER_MS = 60_000

const newestFirst = Order.flip(
	Order.mapInput(DateTime.Order, (row: { readonly firstSeen: DateTime.Utc }) => row.firstSeen),
)

/**
 * A service's deployed versions per environment, newest first by the
 * time each version's first span arrived. The source for every "since the deploy" tool.
 */
export const serviceDeploysNewestFirst = (
	tool: string,
	context: string,
	service: string,
	environment: string | undefined,
	startTime: string,
	endTime: string,
	source: "commits" | "versions",
) =>
	withTenantExecutor(
		Effect.gen(function* () {
			const executor = yield* WarehouseExecutor
			const opts = {
				serviceName: service,
				...Option.match(Option.fromUndefinedOr(environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environments: [environment] }),
				}),
				minutePrecision: false,
				limit: 100,
			}
			const params = { orgId: executor.orgId, startTime, endTime }
			// A service.version string need not identify a Git commit.
			const read = { profile: "aggregation", context } as const
			const rows: ReadonlyArray<Omit<typeof CH.serviceVersionsRowSchema.Type, "live">> =
				source === "commits"
					? yield* executor
							.compiledQuery(
								CH.compile(CH.serviceDeploymentsQuery(opts), params, {
									rowSchema: CH.serviceDeploymentsRowSchema,
								}),
								read,
							)
							.pipe(
								Effect.map(
									Arr.map((row) => ({
										...row,
										serviceVersion: "",
										comparisonIssue: "" as const,
									})),
								),
							)
					: yield* executor.compiledQuery(
							CH.compile(CH.serviceVersionsQuery(opts), params, {
								rowSchema: CH.serviceVersionsRowSchema,
							}),
							read,
						)
			return Arr.sort(rows, newestFirst)
		}),
	).pipe(Effect.catchTags(warehouseToMcpHandlers(tool)))

export interface Period {
	readonly st: WarehouseDateTime
	readonly et: WarehouseDateTime
}

export interface DeployWindows {
	readonly previous: Period
	readonly current: Period
	readonly deploy: {
		readonly service: string
		readonly environment: string
		readonly commitSha: string
		readonly serviceVersion?: string
		readonly firstSeen: WarehouseDateTime
	}
}

/**
 * The hour after `service`'s newest deploy (up to now) and the same length before it. The
 * deploy is the newest version's first span in the environment, given or the newest deploy's;
 * it needs a previous version there, or it is only the oldest version still running.
 */
export const deployWindows = Effect.fn("McpTool.deployWindows")(function* (
	tool: string,
	service: string,
	environment: string | undefined,
) {
	const now = yield* Clock.currentTimeMillis
	const lookbackStart = Num.subtract(now, DEPLOY_LOOKBACK_MS)
	const deploys = yield* serviceDeploysNewestFirst(
		tool,
		`${tool}.deploys`,
		service,
		environment,
		warehouseDateTime(lookbackStart),
		warehouseDateTime(now),
		"versions",
	)
	// Only the latest row in each environment can anchor a deploy. Prefer the
	// newest usable pair, keeping the specific error if every pair is ambiguous.
	const histories = Arr.groupBy(deploys, (row) => row.environment)
	const candidates = Arr.filter(deploys, (row) => {
		const history = histories[row.environment]
		return history?.[0] === row && history.length >= 2
	})
	const env =
		environment ??
		Arr.findFirst(candidates, (row) => row.comparisonIssue === "").pipe(
			Option.map((row) => row.environment),
			Option.getOrUndefined,
		) ??
		candidates[0]?.environment
	const [newest, previous] = Arr.filter(deploys, (row) => row.environment === env)
	const boundaryMs = newest === undefined ? 0 : DateTime.toEpochMillis(newest.firstSeen)
	if (
		newest === undefined ||
		previous === undefined ||
		Num.subtract(boundaryMs, lookbackStart) < LOOKBACK_EDGE_MS
	) {
		return yield* new McpInvalidInputError({
			message: `${service} shows no deploy in the last 14 days${env === undefined ? "" : ` in ${env}`}: it needs two versions (vcs.ref.head.revision or service.version) with the newer one first seen inside that window. service_deployments lists the versions it reports; otherwise pass around_time with the deploy time.`,
			parameter: "service",
		})
	}
	if (newest.comparisonIssue !== "") {
		const reason =
			newest.comparisonIssue === "mixed_identifiers"
				? "Revision and version-only observations may describe the same release."
				: "The first observed version falls at the trace retention boundary."
		return yield* new McpInvalidInputError({
			message: `${reason} Pass around_time with the known deploy time for ${service}.`,
			parameter: "since_deploy",
		})
	}
	if (Num.subtract(now, boundaryMs) < MIN_AFTER_MS) {
		return yield* new McpNotReadyError({
			message: `${service}'s newest deploy (${newest.serviceVersion || Str.slice(0, 7)(newest.commitSha)}) is under a minute old; its after window has nothing to compare yet.`,
			retryAfterSeconds: Math.ceil(
				Num.divideUnsafe(Num.subtract(MIN_AFTER_MS, Num.subtract(now, boundaryMs)), 1000),
			),
		})
	}
	const boundary = warehouseDateTime(boundaryMs)
	const currentEndMs = Num.ReducerMin.combine(now, Num.sum(boundaryMs, HOUR_MS))
	return {
		previous: {
			st: warehouseDateTime(Num.subtract(Num.multiply(2, boundaryMs), currentEndMs)),
			et: boundary,
		},
		current: { st: boundary, et: warehouseDateTime(currentEndMs) },
		deploy: {
			service: newest.serviceName,
			environment: newest.environment,
			commitSha: newest.commitSha,
			...(newest.serviceVersion ? { serviceVersion: newest.serviceVersion } : undefined),
			firstSeen: boundary,
		},
	} satisfies DeployWindows
})

const HALF_WINDOW_MS = Num.multiply(Num.multiply(30, 60), 1000)

/**
 * Two periods to compare: up to a half hour either side of `around_time`, or the current period
 * (default the last hour) and the previous one (default the same length just before it). Neither
 * runs past now: minutes that have not happened yet would divide away the current rate.
 */
export const resolveComparisonWindows = (params: {
	readonly around_time?: WarehouseDateTime | undefined
	readonly current_start?: WarehouseDateTime | undefined
	readonly current_end?: WarehouseDateTime | undefined
	readonly previous_start?: WarehouseDateTime | undefined
	readonly previous_end?: WarehouseDateTime | undefined
}): Effect.Effect<{ readonly previous: Period; readonly current: Period }, McpInvalidInputError> =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		if (params.around_time !== undefined) {
			const center = parseWarehouseDateTime(params.around_time)
			// Whole seconds, as the bounds are written, so both periods are the same length.
			const elapsed = Num.multiply(Math.floor(Num.divideUnsafe(Num.subtract(now, center), 1000)), 1000)
			const width = Num.ReducerMin.combine(HALF_WINDOW_MS, elapsed)
			if (width < MIN_AFTER_MS) {
				return yield* new McpInvalidInputError({
					message: `around_time (${params.around_time}) needs at least a minute after it to compare; it is now ${warehouseDateTime(now)} UTC.`,
					parameter: "around_time",
				})
			}
			return {
				previous: { st: warehouseDateTime(Num.subtract(center, width)), et: params.around_time },
				current: { st: params.around_time, et: warehouseDateTime(Num.sum(center, width)) },
			}
		}
		const untilNow = (end: WarehouseDateTime) =>
			parseWarehouseDateTime(end) < now ? end : warehouseDateTime(now)
		const ce = params.current_end === undefined ? warehouseDateTime(now) : untilNow(params.current_end)
		const cs =
			params.current_start ?? warehouseDateTime(Num.subtract(parseWarehouseDateTime(ce), HOUR_MS))
		if (parseWarehouseDateTime(cs) > parseWarehouseDateTime(ce)) {
			return yield* new McpInvalidInputError({
				message: `current_start (${cs}) is after current_end (${ce}).`,
				parameter: "current_start",
			})
		}
		const pe = params.previous_end === undefined ? cs : untilNow(params.previous_end)
		const ps =
			params.previous_start ??
			warehouseDateTime(
				Num.subtract(
					parseWarehouseDateTime(pe),
					Num.subtract(parseWarehouseDateTime(ce), parseWarehouseDateTime(cs)),
				),
			)
		if (parseWarehouseDateTime(ps) > parseWarehouseDateTime(pe)) {
			return yield* new McpInvalidInputError({
				message: `previous_start (${ps}) is after previous_end (${pe}).`,
				parameter: "previous_start",
			})
		}
		return { previous: { st: ps, et: pe }, current: { st: cs, et: ce } }
	})

/** `since_deploy` sets both windows itself, so any other window parameter would be ignored. */
export const rejectBoundsWithDeploy = (params: {
	readonly since_deploy?: boolean | undefined
	readonly around_time?: string | undefined
	readonly current_start?: string | undefined
	readonly current_end?: string | undefined
	readonly previous_start?: string | undefined
	readonly previous_end?: string | undefined
}): Effect.Effect<void, McpInvalidInputError> => {
	if (params.since_deploy !== true) return Effect.void
	const extra = Arr.filter(
		["around_time", "current_start", "current_end", "previous_start", "previous_end"] as const,
		(key) => params[key] !== undefined,
	)
	return extra.length === 0
		? Effect.void
		: Effect.fail(
				new McpInvalidInputError({
					message: `\`since_deploy\` sets both windows from the deploy, so it cannot be combined with ${Arr.join(extra, ", ")}. Drop one or the other.`,
					...Option.match(Option.fromUndefinedOr(extra[0]), {
						onNone: () => undefined,
						onSome: (value) => ({ parameter: value }),
					}),
				}),
			)
}

/**
 * Periods longer than `maxHours` cut down from their far side: the previous period keeps its end,
 * the current one its start, so the boundary stays put. For tools that sample nearest the boundary.
 */
export const trimComparisonWindows = (
	windows: { readonly previous: Period; readonly current: Period },
	maxHours: number,
): {
	readonly windows: { readonly previous: Period; readonly current: Period }
	readonly trimmed: ReadonlyArray<string>
} => {
	const maxMs = Num.multiply(maxHours, HOUR_MS)
	const lengthOf = (p: Period) => Num.subtract(parseWarehouseDateTime(p.et), parseWarehouseDateTime(p.st))
	const previousTooLong = lengthOf(windows.previous) > maxMs
	const currentTooLong = lengthOf(windows.current) > maxMs
	const previous = previousTooLong
		? {
				st: warehouseDateTime(Num.subtract(parseWarehouseDateTime(windows.previous.et), maxMs)),
				et: windows.previous.et,
			}
		: windows.previous
	const current = currentTooLong
		? {
				st: windows.current.st,
				et: warehouseDateTime(Num.sum(parseWarehouseDateTime(windows.current.st), maxMs)),
			}
		: windows.current
	const note = (name: string, p: Period, from: Period) =>
		`The ${name} period spanned ${Num.round(Num.divideUnsafe(lengthOf(from), HOUR_MS), 0)} hours; each covers at most ${maxHours}, so it was cut to ${p.st} to ${p.et}.`
	return {
		windows: { previous, current },
		trimmed: [
			...(previousTooLong ? [note("previous", previous, windows.previous)] : []),
			...(currentTooLong ? [note("current", current, windows.current)] : []),
		],
	}
}

/** Each period non-empty and within `maxHours`, and the previous one over before the current one starts. */
export const checkComparisonWindows = (
	windows: { readonly previous: Period; readonly current: Period },
	maxHours: number,
): Effect.Effect<void, McpInvalidInputError> =>
	Effect.forEach(
		[
			["previous", windows.previous],
			["current", windows.current],
		] as const,
		([name, p]) => {
			const ms = Num.subtract(parseWarehouseDateTime(p.et), parseWarehouseDateTime(p.st))
			if (ms <= 0)
				return Effect.fail(
					new McpInvalidInputError({
						message: `The ${name} period is empty or reversed (${p.st} to ${p.et}).`,
						parameter: `${name}_start`,
					}),
				)
			if (ms > Num.multiply(maxHours, HOUR_MS))
				return Effect.fail(
					new McpInvalidInputError({
						message: `The ${name} period spans ${Num.round(Num.divideUnsafe(ms, HOUR_MS), 0)} hours; each period covers at most ${maxHours}.`,
						parameter: `${name}_start`,
					}),
				)
			return Effect.void
		},
		{ discard: true },
	).pipe(
		Effect.andThen(
			parseWarehouseDateTime(windows.previous.et) > parseWarehouseDateTime(windows.current.st)
				? Effect.fail(
						new McpInvalidInputError({
							message: `The previous period (${windows.previous.st} to ${windows.previous.et}) overlaps the current one (from ${windows.current.st}), so logs in the overlap would count on both sides. End previous_end at or before current_start.`,
							parameter: "previous_end",
						}),
					)
				: Effect.void,
		),
	)
