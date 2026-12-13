// How `profile_hotspots` reads to a model: one body per mode over the same output. Function and
// file names are the profiled program's own text: clipped into table cells (the table escapes
// them), JSON-quoted anywhere else.
import type { ProfileHotspotsOutput } from "@maple/domain/mcp-outputs"
import { formatDuration, formatNumber } from "@maple/domain/format"
import { CH } from "@maple/query-engine"
import { Number as Num, Array as Arr, Option, Result, String as Str } from "effect"
import { formatPointsDelta, percentOf, truncate, untrustedText } from "./format"
import { formatBytes } from "./infra-render"
import { doc, type DocBlock, type NextCall, type ToolArgValue, type ToolDoc } from "./tool-doc"

type Output = typeof ProfileHotspotsOutput.Type

const NAME_CHARS = 80
/** A function name a later call can pass as `function`: clipped late, so most names stay whole. */
const FUNCTION_CHARS = 200
/** A frame in a stack row: shorter than a table's own name cell, a row holds many. */
const FRAME_CHARS = 60

/** A sampled value in its unit: CPU nanoseconds as a duration, allocations as bytes. */
export const formatProfileValue = (unit: string, value: number): string =>
	unit === "nanoseconds"
		? formatDuration(Num.divideUnsafe(value, 1_000_000))
		: unit === "bytes"
			? formatBytes(value)
			: formatNumber(value)

/**
 * Average cores over the profiled windows, for `cpu` over whole profiles only: the samples linked
 * to a trace or a span are a slice of windows that `durationNano` counts whole.
 */
const averageCores = (
	row: { sampleType: string; sampleUnit: string; value: number; durationNano: number },
	isSlice: boolean,
) =>
	!isSlice && row.sampleType === "cpu" && row.sampleUnit === "nanoseconds" && row.durationNano > 0
		? Option.some(Num.divideUnsafe(row.value, row.durationNano).toFixed(2))
		: Option.none<string>()

const location = (frame: { readonly file: string; readonly line: number }) =>
	frame.file === "" ? "-" : truncate(`${frame.file}:${frame.line}`, NAME_CHARS)

/** The sample type read, quoted: the profiled program's SDK names it, not Maple. */
const typeName = (output: Output) =>
	Option.match(Option.fromUndefinedOr(output.sampleType), {
		onNone: () => "",
		onSome: (name) => untrustedText(name, NAME_CHARS),
	})

const isLinkedSlice = (output: Output) => output.traceId !== undefined || output.spanId !== undefined

const sampleTypesTable = (output: Output): ReadonlyArray<DocBlock> => [
	doc.heading("Sample types"),
	doc.table(
		["Type", "Total", "Avg cores", "Profiles"],
		Arr.map(output.sampleTypes, (row) => [
			truncate(row.sampleType, NAME_CHARS),
			formatProfileValue(row.sampleUnit, row.value),
			Option.getOrElse(averageCores(row, isLinkedSlice(output)), () => "-"),
			formatNumber(row.profiles),
		]),
	),
]

const topBlocks = (output: Output, value: (n: number) => string): ReadonlyArray<DocBlock> => [
	doc.heading(`Top functions by self ${typeName(output)}`),
	output.functions.length === 0
		? doc.text("No stacks in this sample type.")
		: doc.table(
				["Function", "Self", "Self %", "Total", "Total %", "Location"],
				Arr.map(output.functions, (fn) => [
					truncate(fn.name, FUNCTION_CHARS),
					value(fn.self),
					percentOf(fn.self, output.totalValue),
					value(fn.total),
					percentOf(fn.total, output.totalValue),
					location(fn),
				]),
			),
]

const callerBlocks = (output: Output, value: (n: number) => string): ReadonlyArray<DocBlock> => {
	const callers = output.callers ?? []
	const name = untrustedText(output.function ?? "", FUNCTION_CHARS)
	return [
		doc.heading(`Callers of ${name}`),
		callers.length === 0
			? doc.text(
					`No stack in this scope has a frame named exactly ${name}. Names match whole and case sensitive: one a table clipped with "..." cannot be looked up.`,
				)
			: doc.table(
					["Caller", "Value", "% of the function", "Location"],
					Arr.map(callers, (caller) => [
						truncate(caller.name, FUNCTION_CHARS),
						value(caller.value),
						percentOf(caller.value, output.totalValue),
						location(caller),
					]),
				),
	]
}

/** Frames one stack row shows; a deeper stack keeps its innermost. */
const stackCell = (stack: NonNullable<Output["stacks"]>[number]) => {
	const names = Arr.map(stack.frames, (frame) => truncate(frame.name, FRAME_CHARS))
	const shown = Arr.join(names, " > ")
	return stack.omittedFrames === 0 ? shown : `(${stack.omittedFrames} outer frames) > ${shown}`
}

const stackBlocks = (output: Output, value: (n: number) => string): ReadonlyArray<DocBlock> => {
	const stacks = output.stacks ?? []
	const title = Option.fromUndefinedOr(output.function).pipe(
		Option.map((name) => `Heaviest stacks through ${untrustedText(name, FUNCTION_CHARS)}`),
		Option.getOrElse(() => "Heaviest stacks"),
	)
	return [
		doc.heading(title),
		stacks.length === 0
			? doc.text("No stacks match in this scope.")
			: doc.table(
					[
						"Value",
						// With `function` the total read is the function's own, not the scope's.
						output.function === undefined ? "%" : "% of the function",
						"Stack (root first)",
						"Leaf location",
					],
					Arr.map(stacks, (stack) => [
						value(stack.value),
						percentOf(stack.value, output.totalValue),
						stackCell(stack),
						Option.match(Arr.last(stack.frames), { onNone: () => "-", onSome: location }),
					]),
				),
	]
}

const share = (value: number, whole: number) => (whole > 0 ? Num.divideUnsafe(value, whole) : 0)

const diffBlocks = (output: Output, value: (n: number) => string): ReadonlyArray<DocBlock> => {
	const baseline = output.baseline
	if (baseline === undefined) return []
	const changes = output.changes ?? []
	const current = Arr.findFirst(output.sampleTypes, (row) => row.sampleType === output.sampleType)
	const sideRow = (
		side: string,
		range: Output["timeRange"],
		version: string | undefined,
		total: number,
		profiles: number,
	) => [
		side,
		`${range.start} to ${range.end}`,
		Option.match(Option.fromUndefinedOr(version), {
			onNone: () => "any",
			onSome: (name) => truncate(name, NAME_CHARS),
		}),
		value(total),
		formatNumber(profiles),
	]
	return [
		doc.heading("Compared profiles"),
		doc.table(
			["Side", "Window", "Version", "Total", "Profiles"],
			[
				sideRow(
					"Before",
					baseline.timeRange,
					baseline.version,
					baseline.totalValue,
					baseline.profiles,
				),
				sideRow(
					"After",
					output.timeRange,
					output.version,
					output.totalValue,
					Option.match(current, { onNone: () => 0, onSome: (row) => row.profiles }),
				),
			],
		),
		doc.heading(`Functions by change in their share of self ${typeName(output)}`),
		changes.length === 0
			? doc.text(
					baseline.totalValue === 0
						? "The earlier side has no samples of this type, so there is nothing to compare with. Check its window and version."
						: "No function's share moved between the two sides.",
				)
			: doc.table(
					[
						"Function",
						"Self before",
						"Self after",
						"Share before",
						"Share after",
						"Change",
						"Location",
					],
					Arr.map(changes, (fn) => {
						const before = share(fn.beforeSelf, baseline.totalValue)
						const after = share(fn.afterSelf, output.totalValue)
						return [
							truncate(fn.name, FUNCTION_CHARS),
							value(fn.beforeSelf),
							value(fn.afterSelf),
							percentOf(fn.beforeSelf, baseline.totalValue),
							percentOf(fn.afterSelf, output.totalValue),
							formatPointsDelta(after, before),
							location(fn),
						]
					}),
				),
	]
}

const attributeOf = (output: Output, key: string) =>
	Arr.findFirst(output.attributes ?? [], (pair) => pair.key === key).pipe(
		Option.map((pair) => pair.value),
		Option.getOrUndefined,
	)

/** The arguments that put another call on this read's scope. */
const carried = (output: Output): Readonly<Record<string, ToolArgValue | undefined>> => {
	const other = Arr.findFirst(
		output.attributes ?? [],
		(pair) => pair.key !== CH.PROFILE_POD_ATTRIBUTE && pair.key !== CH.PROFILE_THREAD_ATTRIBUTE,
	)
	return {
		service: output.serviceName,
		environment: output.environment,
		trace_id: output.traceId,
		span_id: output.spanId,
		version: output.version,
		instance: output.instance,
		pod: attributeOf(output, CH.PROFILE_POD_ATTRIBUTE),
		thread: attributeOf(output, CH.PROFILE_THREAD_ATTRIBUTE),
		attribute_key: Option.getOrUndefined(Option.map(other, (pair) => pair.key)),
		attribute_value: Option.getOrUndefined(Option.map(other, (pair) => pair.value)),
		start_time: output.timeRange.start,
		end_time: output.timeRange.end,
	}
}

const isNarrowed = (output: Output) =>
	output.version !== undefined || output.instance !== undefined || (output.attributes ?? []).length > 0

const emptyOf = (output: Output): NonNullable<ToolDoc["empty"]> => ({
	message: `No profiles from ${output.serviceName}${isLinkedSlice(output) ? " linked to this trace or span" : ""}${isNarrowed(output) ? " match the filters" : ""} in the given time range.`,
	hints: [
		...(isNarrowed(output)
			? ["Drop version, instance, pod, thread or attribute filters to see what the service sent."]
			: []),
		...(output.mode === "diff"
			? [
					"A diff ranks the later side's functions, so that side needs samples: check its window and `version`.",
				]
			: []),
		"Profiles exist only where the service runs a profiler (the Maple SDK's `profiling: true`).",
		"Ingest refuses profile uploads from an org whose plan lacks profiles, so a profiled service can still show none.",
		"Widen start_time/end_time if the service exported profiles earlier.",
	],
})

const bodyOf = (output: Output): ReadonlyArray<DocBlock> => {
	const value = (n: number) => formatProfileValue(output.sampleUnit ?? "", n)
	switch (output.mode) {
		case "top":
			return [...sampleTypesTable(output), ...topBlocks(output, value)]
		case "callers":
			return callerBlocks(output, value)
		case "stacks":
			return stackBlocks(output, value)
		case "diff":
			return diffBlocks(output, value)
	}
}

const TOOL = "profile_hotspots"

/** Where this read leads: the heaviest function's callers and stacks, the other types, a diff. */
const nextOf = (output: Output): ReadonlyArray<NextCall> => {
	const scope = { ...carried(output), sample_type: output.sampleType }
	const heaviest = Arr.head(output.functions)
	const others = Arr.dedupe(
		Arr.filterMap(output.sampleTypes, (row) =>
			row.sampleType === output.sampleType ? Result.failVoid : Result.succeed(row.sampleType),
		),
	)
	const forFunction = (mode: "callers" | "stacks", name: string, why: string) =>
		doc.next(TOOL, { ...scope, mode, function: name }, why)
	return Arr.getSomes([
		Option.map(Option.fromUndefinedOr(output.traceId), (traceId) =>
			doc.next("inspect_trace", { trace_id: traceId }, "see the spans these samples ran under"),
		),
		output.mode === "top"
			? Option.map(heaviest, (fn) =>
					forFunction("callers", fn.name, "see who calls the heaviest function"),
				)
			: Option.none(),
		output.mode === "callers"
			? Option.map(Option.fromUndefinedOr(output.function), (name) =>
					forFunction("stacks", name, "read the whole stacks it is on"),
				)
			: Option.none(),
		output.mode === "stacks"
			? Option.map(Option.fromUndefinedOr(output.function), (name) =>
					forFunction("callers", name, "see who calls it"),
				)
			: Option.none(),
		...(output.mode === "top"
			? Arr.map(Arr.take(others, 2), (sampleType) =>
					Option.some(
						doc.next(
							TOOL,
							{ ...scope, sample_type: sampleType },
							`read the ${untrustedText(sampleType, NAME_CHARS)} profile`,
						),
					),
				)
			: []),
		output.mode === "top" && !isLinkedSlice(output) && output.sampleTypes.length > 0
			? Option.some(doc.next(TOOL, { ...scope, mode: "diff" }, "compare with the window before"))
			: Option.none(),
		Option.some(
			doc.next(
				"get_service_top_operations",
				{
					service: output.serviceName,
					environment: output.environment,
					start_time: output.timeRange.start,
					end_time: output.timeRange.end,
				},
				"find the operations that run this code",
			),
		),
	])
}

const TITLES = {
	top: "Profile Hotspots",
	callers: "Profile Callers",
	stacks: "Profile Stacks",
	diff: "Profile Diff",
} as const satisfies Record<Output["mode"], string>

const noticesOf = (output: Output): ReadonlyArray<string> => [
	...(output.truncated
		? [
				`Read the heaviest stacks of ${formatNumber(output.totalStacks)}; percentages are of ${output.function === undefined ? "the whole scope" : "all the function's stacks"}, so the listed rows may sum to less than 100%.`,
			]
		: []),
	...(output.baseline?.truncated === true
		? [
				`The earlier side read the heaviest stacks of ${formatNumber(output.baseline.totalStacks)}, so a light function can read as new.`,
			]
		: []),
	...(output.mode === "diff"
		? ["Shares are of each side's whole profile: the two sides need not cover the same profiled time."]
		: []),
	...(output.spanId === undefined
		? []
		: ["A sample belongs to the innermost span running, so a span's children hold their own samples."]),
]

export const renderProfileHotspots = (output: Output): ToolDoc => {
	const hasProfiles = output.sampleTypes.length > 0
	const notices = hasProfiles ? noticesOf(output) : []
	return {
		title: `${TITLES[output.mode]}: ${output.serviceName}`,
		scope: [
			["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
			["Environment", output.environment],
			["Trace", output.traceId],
			["Span", output.spanId],
			["Version", output.version],
			["Instance", output.instance],
			...Arr.map(
				output.attributes ?? [],
				(pair) =>
					[untrustedText(pair.key, NAME_CHARS), untrustedText(pair.value, NAME_CHARS)] as const,
			),
			["Sample type", Option.getOrUndefined(Option.liftPredicate(typeName(output), Str.isNonEmpty))],
		],
		...(hasProfiles ? undefined : { empty: emptyOf(output) }),
		blocks: hasProfiles ? bodyOf(output) : [],
		...(notices.length > 0 ? { notices } : undefined),
		next: nextOf(output),
	}
}
