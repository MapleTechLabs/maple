import { McpInvalidInputError, McpQueryBudgetError, type McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { renderProfileHotspots } from "../lib/profile-render"
import { untrustedText } from "../lib/format"
import { Number as Num, Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import {
	callersOf,
	diffFunctions,
	heaviestStacks,
	type ProfileStack,
	topFunctions,
} from "@maple/domain/profiles"
import { ProfileSampleTypesRequest, ProfileStacksRequest, type TenantContext } from "@maple/domain/http"
import { CH, parseWarehouseDateTime, warehouseDateTime, type WarehouseDateTime } from "@maple/query-engine"
import { makeProfileReads } from "@maple/backend-core/queries/profile-reads"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"

const TOOL = "profile_hotspots"

const WINDOW = P.timeWindow({ defaultHours: 1, maxHours: MCP_SEARCH_MAX_HOURS })

const HOUR_MS = 3_600_000

const MODES = ["top", "callers", "stacks", "diff"] as const
type Mode = (typeof MODES)[number]

/** The sample type read when none is asked for: CPU is what "where does the time go" means. */
const DEFAULT_SAMPLE_TYPE = "cpu"

/** A sample type name in a message: the producer wrote it, so it is quoted and clipped. */
const TYPE_CHARS = 80

/** Whole stacks one answer lists at most: a row carries up to STACK_FRAMES names. */
const STACKS_MAX = 25

/** Frames one stack keeps in the answer, innermost last: a deeper stack loses its root end. */
const STACK_FRAMES = 48

interface Period {
	readonly st: WarehouseDateTime
	readonly et: WarehouseDateTime
}

type Reads = ReturnType<typeof makeProfileReads>

/** `catchTags` handlers for the profile reads: a timeout is a budget error, a refusal bad input. */
const readHandlers = (pipe: string) => ({
	"@maple/http/errors/QueryEngineTimeoutError": () =>
		Effect.fail(
			new McpQueryBudgetError({
				message: "The profile read ran past its time limit. Narrow start_time/end_time.",
				pipeName: pipe,
				setting: "max_execution_time",
			}),
		),
	// A stacks read too large to return even at the smaller cap: a shorter window fixes it.
	"@maple/http/errors/QueryEngineValidationError": (error: { readonly message: string }) =>
		Effect.fail(new McpInvalidInputError({ message: error.message, parameter: "start_time" })),
	...warehouseReadToMcpHandlers(pipe),
})

/** `make(value)` when the value is set: a request's optional key is left out, never `undefined`. */
const whenSet = <A, B>(value: A | undefined, make: (value: A) => B): B | undefined =>
	Option.fromUndefinedOr(value).pipe(Option.map(make), Option.getOrUndefined)

interface ModeParams {
	readonly mode?: Mode | undefined
	readonly function?: string | undefined
	readonly trace_id?: string | undefined
	readonly span_id?: string | undefined
	readonly compare_version?: string | undefined
	readonly compare_start_time?: WarehouseDateTime | undefined
	readonly compare_end_time?: WarehouseDateTime | undefined
}

const comparesOf = (params: ModeParams) =>
	params.compare_version !== undefined ||
	params.compare_start_time !== undefined ||
	params.compare_end_time !== undefined

/** The mode asked for, or the one the other parameters imply; a parameter of another mode is refused. */
const modeOf = (params: ModeParams): Effect.Effect<Mode, McpInvalidInputError> => {
	const mode =
		params.mode ?? (comparesOf(params) ? "diff" : params.function === undefined ? "top" : "stacks")
	if (mode === "callers" && params.function === undefined) {
		return Effect.fail(
			new McpInvalidInputError({
				message: "mode=callers needs `function`: a name exactly as mode=top lists it.",
				parameter: "function",
				example: 'mode="callers" function="parseRow"',
			}),
		)
	}
	if (params.function !== undefined && (mode === "top" || mode === "diff")) {
		return Effect.fail(
			new McpInvalidInputError({
				message: `\`function\` applies to mode=callers and mode=stacks, not mode=${mode}.`,
				parameter: "function",
			}),
		)
	}
	if (mode !== "diff" && comparesOf(params)) {
		return Effect.fail(
			new McpInvalidInputError({
				message: `compare_version, compare_start_time and compare_end_time apply to mode=diff, not mode=${mode}.`,
				parameter: "mode",
			}),
		)
	}
	// One trace or span lives in one window and one release: its earlier side is always empty.
	if (mode === "diff" && (params.trace_id !== undefined || params.span_id !== undefined)) {
		return Effect.fail(
			new McpInvalidInputError({
				message: "mode=diff compares whole profiles: drop trace_id and span_id.",
				parameter: params.trace_id === undefined ? "span_id" : "trace_id",
			}),
		)
	}
	return Effect.succeed(mode)
}

interface FilterParams {
	readonly pod?: string | undefined
	readonly thread?: string | undefined
	readonly attribute_key?: string | undefined
	readonly attribute_value?: string | undefined
}

/** Pod, thread and the free attribute as the pairs a read matches; a key without its value is refused. */
const attributesOf = (
	params: FilterParams,
): Effect.Effect<ReadonlyArray<CH.ProfileAttributeFilter>, McpInvalidInputError> =>
	(params.attribute_key === undefined) === (params.attribute_value === undefined)
		? Effect.succeed(
				Arr.getSomes([
					Option.map(Option.fromUndefinedOr(params.pod), (value) => ({
						key: CH.PROFILE_POD_ATTRIBUTE,
						value,
					})),
					Option.map(Option.fromUndefinedOr(params.thread), (value) => ({
						key: CH.PROFILE_THREAD_ATTRIBUTE,
						value,
					})),
					Option.all({
						key: Option.fromUndefinedOr(params.attribute_key),
						value: Option.fromUndefinedOr(params.attribute_value),
					}),
				]),
			)
		: Effect.fail(
				new McpInvalidInputError({
					message: "`attribute_key` and `attribute_value` go together.",
					parameter: params.attribute_key === undefined ? "attribute_key" : "attribute_value",
					example: 'attribute_key="host.name" attribute_value="web-1"',
				}),
			)

/**
 * The earlier side of a diff. With no bounds it is the window right before this one, or this same
 * window when another version is compared; one bound alone takes the window's length.
 */
const baselineWindowOf = (
	params: ModeParams,
	current: Period,
): Effect.Effect<Period, McpInvalidInputError> => {
	const length = Num.subtract(parseWarehouseDateTime(current.et), parseWarehouseDateTime(current.st))
	const hasBounds = params.compare_start_time !== undefined || params.compare_end_time !== undefined
	if (!hasBounds && params.compare_version !== undefined) return Effect.succeed(current)
	const et =
		params.compare_end_time ??
		Option.fromUndefinedOr(params.compare_start_time).pipe(
			Option.map((start) => warehouseDateTime(Num.sum(parseWarehouseDateTime(start), length))),
			Option.getOrElse(() => current.st),
		)
	const st =
		params.compare_start_time ?? warehouseDateTime(Num.subtract(parseWarehouseDateTime(et), length))
	const ms = Num.subtract(parseWarehouseDateTime(et), parseWarehouseDateTime(st))
	return ms > 0 && ms <= Num.multiply(MCP_SEARCH_MAX_HOURS, HOUR_MS)
		? Effect.succeed({ st, et })
		: Effect.fail(
				new McpInvalidInputError({
					message: `The compared window (${st} to ${et}) is empty, reversed or longer than ${MCP_SEARCH_MAX_HOURS} hours.`,
					parameter: "compare_start_time",
				}),
			)
}

/** The earlier side of a diff: its window and its version, which must differ from this side's. */
const comparisonOf = (params: ModeParams & { readonly version?: string | undefined }, current: Period) =>
	Effect.gen(function* () {
		const version = params.compare_version ?? params.version
		const earlier = yield* baselineWindowOf(params, current)
		const isSameWindow = earlier.st === current.st && earlier.et === current.et
		if (isSameWindow && version === params.version) {
			return yield* new McpInvalidInputError({
				message: "Both sides of the diff are the same window and version.",
				parameter: "compare_version",
			})
		}
		// Without `version` the later side is every release in the window, the earlier one included.
		if (isSameWindow && params.version === undefined) {
			return yield* new McpInvalidInputError({
				message:
					"`compare_version` over the same window needs `version`: the later release to compare it with.",
				parameter: "version",
				example: 'version="2.0.0" compare_version="1.9.0"',
			})
		}
		return { earlier, version }
	})

const decodeScope = (input: typeof ProfileSampleTypesRequest.Encoded) =>
	Schema.decodeEffect(ProfileSampleTypesRequest)(input).pipe(
		Effect.mapError(
			(error) => new McpInvalidInputError({ message: `Invalid profile scope: ${error.message}` }),
		),
	)

interface SampleTypeRow {
	readonly sampleType: string
	readonly sampleUnit: string
}

/** One sample type's heaviest stacks in a scope, optionally only those a function is on. */
const readStacks = (
	reads: Reads,
	tenant: TenantContext,
	scope: ProfileSampleTypesRequest,
	chosen: SampleTypeRow,
	functionName?: string,
) =>
	// Decoded, not constructed: a stored sample type can be longer than a request allows.
	Schema.decodeEffect(ProfileStacksRequest)({
		...scope,
		sampleType: chosen.sampleType,
		sampleUnit: chosen.sampleUnit,
		...whenSet(functionName, (name) => ({ functionName: name })),
	}).pipe(
		Effect.mapError(
			() =>
				new McpInvalidInputError({
					message:
						functionName === undefined
							? `The ${untrustedText(chosen.sampleType, TYPE_CHARS)} sample type cannot be read; pick another with sample_type.`
							: "That `function` or sample type cannot be read; a function name is at most 2048 characters.",
					parameter: functionName === undefined ? "sample_type" : "function",
				}),
		),
		Effect.flatMap((request) => reads.stacks(tenant, request)),
		Effect.catchTags(readHandlers("profile_stacks")),
	)

/** A table cell puts a backslash before each backslash and pipe: the name as it was before that. */
const unescapedCell = (name: string) => Str.replace(/\\([\\|])/g, "$1")(name)

const NO_STACKS = { stacks: [], totalValue: 0, totalStacks: 0, truncated: false }

/** A stack as the answer carries it: frames with their files and lines, the innermost kept. */
const clipped = (stack: ProfileStack) => {
	const omittedFrames = Num.ReducerMax.combine(0, Num.subtract(stack.frames.length, STACK_FRAMES))
	return {
		frames: Arr.map(Arr.drop(stack.frames, omittedFrames), (name, index) => ({
			name,
			file: stack.files[Num.sum(omittedFrames, index)] ?? "",
			line: stack.lines[Num.sum(omittedFrames, index)] ?? 0,
		})),
		omittedFrames,
		value: stack.value,
	}
}

export function registerProfileHotspotsTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Profile Hotspots",
		description:
			"Where a service spent its CPU (or allocated memory), from continuous profiling: functions ranked by their own time (`self`), with the time including everything they called (`total`) alongside. " +
			"`mode` reads the same samples other ways: `callers` of one `function`, whole call `stacks` (through `function` when given), or a `diff` of each function's share against the window before, another window (`compare_start_time`/`compare_end_time`) or another release (`compare_version`). " +
			"Pass `trace_id` or `span_id` to read only the samples linked to that trace or span (e.g. a slow trace from find_slow_traces), with start_time/end_time around it: the default window is the last hour. " +
			"Narrow to a release, process, pod, thread or any attribute with `version`, `instance`, `pod`, `thread`, `attribute_key`. " +
			"Also lists the sample types the service sent (cpu, wall, alloc_space, ...). Empty when the service does not run a profiler.",
		parameters: Schema.Struct({
			service: P.text("The service (exact `service.name`)"),
			mode: P.optionalOneOf(
				MODES,
				"What to read: `top` functions, `callers` of `function`, whole `stacks`, or a `diff`. Default: diff when a compare_* parameter is set, stacks when `function` is set, else top",
			),
			function: P.optionalText(
				"A function name exactly as mode=top lists it (case sensitive). Required for callers; narrows stacks to those it is on",
			),
			trace_id: P.optionalText("Only the samples linked to this trace's spans"),
			span_id: P.optionalText(
				"Only the samples linked to this span itself (from inspect_trace); its child spans hold their own",
			),
			sample_type: P.optionalText(
				"Sample type to read (e.g. cpu, wall, alloc_space). Default: cpu, else the first type the service sent",
			),
			environment: P.environment(),
			version: P.optionalText("Only this release (exact `service.version`)"),
			instance: P.optionalText("Only this process (exact `service.instance.id`)"),
			pod: P.optionalText("Only this pod (exact `k8s.pod.name`)"),
			thread: P.optionalText("Only this thread (exact `thread.name`)"),
			attribute_key: P.optionalText(
				"A resource or sample attribute to filter on (e.g. host.name), with `attribute_value`",
			),
			attribute_value: P.optionalText("Exact value for `attribute_key`"),
			compare_version: P.optionalText(
				"diff: the earlier release (exact `service.version`), over the same window unless compare_start_time/compare_end_time are set",
			),
			compare_start_time: P.optionalWindowBound(
				"diff: start of the earlier window (default: the window's length before compare_end_time)",
			),
			compare_end_time: P.optionalWindowBound("diff: end of the earlier window (default: start_time)"),
			...WINDOW.fields,
			limit: P.limit({
				default: 20,
				max: 100,
				description: "Max functions, callers or stacks to return; mode=stacks lists 25 at most",
			}),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading profiles", "Finding hot functions"],
		handler: Effect.fn("McpTool.profileHotspots")(function* (params) {
			const current = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			const reads = makeProfileReads({
				warehouse: yield* WarehouseQueryService,
				queryEngine: yield* QueryEngineService,
			})
			const mode = yield* modeOf(params)
			const attributes = yield* attributesOf(params)
			// The request's and the answer's `attributes` key: left out when nothing filters.
			const filters = Option.map(
				Option.liftPredicate(attributes, Arr.isReadonlyArrayNonEmpty),
				(list) => ({
					attributes: list,
				}),
			)
			// Resolved before any read, so a diff that cannot run costs nothing.
			const comparison = yield* mode === "diff"
				? Effect.asSome(comparisonOf(params, current))
				: Effect.succeedNone
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service,
				"maple.ai.environment": params.environment ?? "all",
				"maple.ai.trace_scoped": params.trace_id !== undefined || params.span_id !== undefined,
				"maple.ai.profile_mode": mode,
				"maple.ai.profile_filters": attributes.length,
			})

			const scopeOf = (period: Period, version: string | undefined) =>
				decodeScope({
					startTime: period.st,
					endTime: period.et,
					serviceName: params.service,
					...whenSet(params.environment, (deploymentEnv) => ({ deploymentEnv })),
					...whenSet(params.trace_id, (traceId) => ({ traceId })),
					...whenSet(params.span_id, (spanId) => ({ spanIds: [spanId] })),
					...whenSet(version, (serviceVersion) => ({ serviceVersion })),
					...whenSet(params.instance, (serviceInstanceId) => ({ serviceInstanceId })),
					...Option.getOrUndefined(filters),
				})
			const scope = yield* scopeOf(current, params.version)
			const sampleTypes = yield* reads
				.sampleTypes(tenant, scope)
				.pipe(Effect.catchTags(readHandlers("profile_sample_types")))
			const base = {
				timeRange: { start: current.st, end: current.et },
				serviceName: params.service,
				mode,
				...whenSet(params.environment, (environment) => ({ environment })),
				...whenSet(params.trace_id, (traceId) => ({ traceId })),
				...whenSet(params.span_id, (spanId) => ({ spanId })),
				...whenSet(params.version, (version) => ({ version })),
				...whenSet(params.instance, (instance) => ({ instance })),
				...Option.getOrUndefined(filters),
				...whenSet(params.function, (name) => ({ function: name })),
				sampleTypes: Arr.map(sampleTypes, (row) => ({
					sampleType: row.sampleType,
					sampleUnit: row.sampleUnit,
					value: row.value,
					profiles: row.profiles,
					durationNano: row.durationNano,
				})),
			}
			const wanted = params.sample_type ?? DEFAULT_SAMPLE_TYPE
			const chosen =
				sampleTypes.find((row) => row.sampleType === wanted) ??
				(params.sample_type === undefined ? sampleTypes[0] : undefined)
			if (chosen === undefined) {
				if (sampleTypes.length > 0) {
					return yield* new McpInvalidInputError({
						message: `No ${untrustedText(wanted, TYPE_CHARS)} samples in this scope. Sample types present: ${Arr.join(
							Arr.map(sampleTypes, (row) => untrustedText(row.sampleType, TYPE_CHARS)),
							", ",
						)}.`,
						parameter: "sample_type",
					})
				}
				return { ...base, totalValue: 0, totalStacks: 0, truncated: false, functions: [] }
			}

			// Callers and stacks read only the stacks the function is on, so the cap is spent on them.
			const first = yield* readStacks(reads, tenant, scope, chosen, params.function)
			// A name copied out of a table cell carries its escapes: a miss is read once without them.
			const retried = Option.fromUndefinedOr(params.function).pipe(
				Option.map(unescapedCell),
				Option.filter((name) => first.stacks.length === 0 && name !== params.function),
			)
			const read = yield* Option.match(retried, {
				onNone: () => Effect.succeed(first),
				onSome: (name) => readStacks(reads, tenant, scope, chosen, name),
			})
			// The answer names the function whose stacks it holds: the unescaped one only if it matched.
			const functionName = Option.getOrElse(
				Option.filter(retried, () => read.stacks.length > 0),
				() => params.function,
			)
			yield* Effect.annotateCurrentSpan({
				"maple.ai.sample_type": chosen.sampleType,
				"maple.profile.truncated": read.truncated,
			})
			const answer = {
				...base,
				sampleType: chosen.sampleType,
				sampleUnit: chosen.sampleUnit,
				totalValue: read.totalValue,
				totalStacks: read.totalStacks,
				truncated: read.truncated,
				...whenSet(functionName, (name) => ({ function: name })),
			}
			if (mode === "callers") {
				const { callers } = callersOf(read, functionName ?? "", params.limit)
				return { ...answer, functions: [], callers }
			}
			if (mode === "stacks") {
				const stacks = Arr.map(
					heaviestStacks(read, functionName, Num.ReducerMin.combine(params.limit, STACKS_MAX)),
					clipped,
				)
				return { ...answer, functions: [], stacks }
			}
			if (Option.isNone(comparison)) {
				const functions = topFunctions(read, params.limit)
				yield* Effect.annotateCurrentSpan({ "result.rowCount": functions.length })
				return { ...answer, functions }
			}

			const { earlier, version: baselineVersion } = comparison.value
			const baselineScope = yield* scopeOf(earlier, baselineVersion)
			const baselineTypes = yield* reads
				.sampleTypes(tenant, baselineScope)
				.pipe(Effect.catchTags(readHandlers("profile_sample_types")))
			const baselineRow = Arr.findFirst(
				baselineTypes,
				(row) => row.sampleType === chosen.sampleType && row.sampleUnit === chosen.sampleUnit,
			)
			// A side without this sample type has nothing to read.
			const before = yield* Option.match(baselineRow, {
				onNone: () => Effect.succeed(NO_STACKS),
				onSome: () => readStacks(reads, tenant, baselineScope, chosen),
			})
			// Against an empty side every function would read as new: the answer says so instead.
			const changes = before.totalValue > 0 ? diffFunctions(before, read, params.limit) : []
			yield* Effect.annotateCurrentSpan({ "result.rowCount": changes.length })
			return {
				...answer,
				functions: [],
				baseline: {
					timeRange: { start: earlier.st, end: earlier.et },
					...whenSet(baselineVersion, (version) => ({ version })),
					totalValue: before.totalValue,
					totalStacks: before.totalStacks,
					truncated: before.truncated,
					profiles: Option.match(baselineRow, { onNone: () => 0, onSome: (row) => row.profiles }),
					durationNano: Option.match(baselineRow, {
						onNone: () => 0,
						onSome: (row) => row.durationNano,
					}),
				},
				changes,
			}
		}),
		render: renderProfileHotspots,
	})
}
