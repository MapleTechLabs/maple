import { Schema } from "effect"
import { OutputTimeRange } from "./shared"

/** One sample type the scope sent, in one unit: `value / durationNano` is average cores for CPU. */
export const ProfileHotspotsSampleType = Schema.Struct({
	sampleType: Schema.String,
	sampleUnit: Schema.String,
	value: Schema.Number,
	profiles: Schema.Number,
	durationNano: Schema.Number,
})

/** A function and the value sampled in it (`self`) and under it (`total`), in the read's unit. */
export const ProfileHotspotsFunction = Schema.Struct({
	name: Schema.String,
	file: Schema.String,
	line: Schema.Number,
	self: Schema.Number,
	total: Schema.Number,
})

/** What the tool answers: top functions, a function's callers, whole stacks, or a comparison. */
export const ProfileHotspotsMode = Schema.Literals(["top", "callers", "stacks", "diff"])
export type ProfileHotspotsMode = typeof ProfileHotspotsMode.Type

/** A frame calling the function directly, with the value of the stacks where it does. */
export const ProfileHotspotsCaller = Schema.Struct({
	name: Schema.String,
	file: Schema.String,
	line: Schema.Number,
	value: Schema.Number,
})

const ProfileHotspotsFrame = Schema.Struct({ name: Schema.String, file: Schema.String, line: Schema.Number })

/** One call stack, root first. A very deep one keeps its innermost frames. */
export const ProfileHotspotsStack = Schema.Struct({
	frames: Schema.Array(ProfileHotspotsFrame),
	/** Frames cut off at the root end. */
	omittedFrames: Schema.Number,
	value: Schema.Number,
})

/** The profile the read is compared with: another window, another version, or both. */
export const ProfileHotspotsBaseline = Schema.Struct({
	timeRange: OutputTimeRange,
	version: Schema.optionalKey(Schema.String),
	totalValue: Schema.Number,
	totalStacks: Schema.Number,
	truncated: Schema.Boolean,
	profiles: Schema.Number,
	durationNano: Schema.Number,
})

/** A function on both sides; shares are of each side's whole profile, `change` in fractions. */
export const ProfileHotspotsChange = Schema.Struct({
	name: Schema.String,
	file: Schema.String,
	line: Schema.Number,
	beforeSelf: Schema.Number,
	afterSelf: Schema.Number,
	beforeTotal: Schema.Number,
	afterTotal: Schema.Number,
	selfShareChange: Schema.Number,
})

export const ProfileHotspotsOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	serviceName: Schema.String,
	mode: ProfileHotspotsMode,
	environment: Schema.optionalKey(Schema.String),
	traceId: Schema.optionalKey(Schema.String),
	spanId: Schema.optionalKey(Schema.String),
	version: Schema.optionalKey(Schema.String),
	instance: Schema.optionalKey(Schema.String),
	/** Pod, thread and attribute filters, as the read applied them. */
	attributes: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String }))),
	/** The function `callers` and `stacks` were read for. */
	function: Schema.optionalKey(Schema.String),
	/** Heaviest first; empty when the scope sent no profiles. */
	sampleTypes: Schema.Array(ProfileHotspotsSampleType),
	/** The sample type the functions are read from; absent with no profiles. */
	sampleType: Schema.optionalKey(Schema.String),
	sampleUnit: Schema.optionalKey(Schema.String),
	/** Every stack of that type in scope, including those past the stack cap. */
	totalValue: Schema.Number,
	totalStacks: Schema.Number,
	/** The read kept the heaviest stacks only: function totals miss the rest. */
	truncated: Schema.Boolean,
	functions: Schema.Array(ProfileHotspotsFunction),
	/** `callers` mode: who calls the function, heaviest first. */
	callers: Schema.optionalKey(Schema.Array(ProfileHotspotsCaller)),
	/** `stacks` mode: the heaviest stacks in scope, or those the function is on. */
	stacks: Schema.optionalKey(Schema.Array(ProfileHotspotsStack)),
	/** `diff` mode: the earlier side, and what moved from it to this read. */
	baseline: Schema.optionalKey(ProfileHotspotsBaseline),
	changes: Schema.optionalKey(Schema.Array(ProfileHotspotsChange)),
})
