import { Array as Arr, Number as Num, Schema } from "effect"
import { probeLabelLimit, probeLabelPattern } from "../probe-label"
import { isSensitiveProbeParameter } from "../probe-sensitive"
import { HttpTaggedError } from "./error-policy"

const label = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(probeLabelLimit),
	Schema.isPattern(probeLabelPattern),
)
const positive = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }))
export const ProbeScope = Schema.Struct({
	service: label.annotate({ description: "Exact service.name configured on the probe client." }),
	environment: label.annotate({ description: "Exact deployment environment, for example staging." }),
})
export type ProbeScope = typeof ProbeScope.Type

const selection = {
	target: label.annotate({
		description: "Target ID from the app's local allowlist, for example checkout.charge.",
	}),
	parameter: Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^[A-Za-z_$][\w$]*$/)).annotate({
		description: "One locally approved scalar parameter name. Never request sensitive values.",
	}),
	max_events: positive(100).annotate({ description: "Maximum captures per process, from 1 to 100." }),
}
// For requests only. Stored revisions and reports keep the plain schema, so old rows stay readable.
const requestedParameter = selection.parameter.check(
	Schema.makeFilter(
		(name) =>
			!isSensitiveProbeParameter(name) || "This parameter is named like a credential or personal data",
	),
)
// Investigation approval covers one short sample and its early stop.
export const investigationLimits = { duration_seconds: 60, max_events: 5 } as const
/** Classify the same service's root spans, independently of the captured argument. */
export const ProbeComparison = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("error") }),
	Schema.Struct({ kind: Schema.Literal("latency"), threshold_ms: positive(900_000) }),
]).annotate({
	description:
		"Compare two traces of the same root operation. Use error for an Error versus a non-error root, or latency with an integer threshold_ms between the observed fast and slow requests.",
})
export type ProbeComparison = typeof ProbeComparison.Type

const operation = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(200),
	Schema.isPattern(/^[^\r\n]+$/u),
)
const traceId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/))
const action = Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(240), Schema.isPattern(/\S/u))
export const ProbeAssessment = Schema.Struct({ eligible: Schema.Boolean, reason: Schema.String })

export const InvestigationProbe = Schema.Struct({
	...ProbeScope.fields,
	target: selection.target,
	parameter: requestedParameter,
	span_name: operation.annotate({
		description: "Exact SDK-declared span operation from list_probe_targets.",
	}),
	root_operation: operation.annotate({ description: "Exact stored request root operation." }),
	trace_id: traceId.annotate({ description: "Affected trace inspected for this incident." }),
	reference_trace_id: Schema.optionalKey(
		traceId.annotate({
			description: "Different normal trace of the same root operation. Required for comparisons.",
		}),
	),
	if_supported: action.annotate({ description: "Next action if the observation supports the hypothesis." }),
	if_refuted: action.annotate({ description: "Different next action if it contradicts the hypothesis." }),
	comparison: Schema.optionalKey(ProbeComparison),
	question: Schema.String.check(
		Schema.isMinLength(8),
		Schema.isMaxLength(320),
		Schema.isPattern(/\S/u),
	).annotate({
		description:
			"What missing observation would distinguish the competing explanations? Never include argument values.",
	}),
})
export type InvestigationProbe = typeof InvestigationProbe.Type

export const CreateProbe = Schema.Struct({
	...ProbeScope.fields,
	...selection,
	parameter: requestedParameter,
	duration_seconds: positive(600).annotate({ description: "Lifetime in seconds, from 1 to 600." }),
})
export type CreateProbe = typeof CreateProbe.Type

export const StopProbe = Schema.Struct({
	...ProbeScope.fields,
	revision: positive(Number.MAX_SAFE_INTEGER).annotate({
		description:
			"Activation revision from create_probe or get_probe. Stopping requires the current activation.",
	}),
})
export type StopProbe = typeof StopProbe.Type

const idle = Schema.Struct({ revision: Schema.Int, target: Schema.Null })
const activation = Schema.Struct({
	revision: Schema.Int,
	...selection,
	expires_at_ms: Schema.Int,
	span_name: Schema.optionalKey(operation),
})
export const ProbeClientConfiguration = Schema.Struct({
	...ProbeScope.fields,
	snapshot: Schema.Union([idle, activation]),
})
export const ProbeSnapshot = Schema.Union([
	idle,
	Schema.Struct({
		...activation.fields,
		root_operation: Schema.optionalKey(operation),
	}),
])
export type ProbeSnapshot = typeof ProbeSnapshot.Type

export const ProbeConfiguration = Schema.Struct({
	...ProbeScope.fields,
	snapshot: ProbeSnapshot,
})
export type ProbeConfiguration = typeof ProbeConfiguration.Type

export class ProbePersistenceError extends HttpTaggedError<ProbePersistenceError>()(
	"@maple/http/errors/ProbePersistenceError",
	{ message: Schema.String },
	{
		status: 503,
		code: "probes_unavailable",
		title: "Probe configuration unavailable",
		message: "Probe configuration is unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

export class ProbeConflictError extends HttpTaggedError<ProbeConflictError>()(
	"@maple/http/errors/ProbeConflictError",
	{ message: Schema.String },
	{
		status: 409,
		code: "probe_conflict",
		title: "Probe revision conflict",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

export const ProbeTarget = Schema.Struct({
	span_name: Schema.optionalKey(operation),
	target: selection.target,
	parameters: Schema.Array(selection.parameter).check(Schema.isMaxLength(32)),
	bound: Schema.Boolean,
})

// A listing reads up to 100 stored reports into one Worker, so one report has to stay small.
export const MAX_REPORTED_PAIRS = 256

export const ProbeReport = Schema.Struct({
	...ProbeScope.fields,
	instance: Schema.String.check(Schema.isUUID()),
	revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	targets: Schema.Array(ProbeTarget).check(
		Schema.isMaxLength(128),
		Schema.makeFilter(
			(targets) =>
				Arr.dedupe(Arr.map(targets, (item) => item.target)).length === targets.length ||
				"Target IDs must be unique per process",
		),
		Schema.makeFilter(
			(targets) =>
				Num.sumAll(Arr.map(targets, (item) => item.parameters.length)) <= MAX_REPORTED_PAIRS ||
				`Report at most ${MAX_REPORTED_PAIRS} target and parameter pairs`,
		),
	),
})
export type ProbeReport = typeof ProbeReport.Type

export const ProbeInventory = Schema.Struct({
	...ProbeScope.fields,
	instances: Schema.Int,
	truncated: Schema.Boolean,
	targets: Schema.Array(
		Schema.Struct({
			target: selection.target,
			parameter: selection.parameter,
			span_name: Schema.optionalKey(operation),
			configured_instances: Schema.Int,
			bound_instances: Schema.Int,
		}),
	),
})

export const VerifyProbe = Schema.Struct({
	...StopProbe.fields,
	comparison: Schema.optionalKey(ProbeComparison),
})

const ProbeSample = Schema.Struct({
	trace_id: Schema.String.check(Schema.isMinLength(1)),
	span_id: Schema.String.check(Schema.isMinLength(1)),
	root_span_id: Schema.String.check(Schema.isMinLength(1)),
	root_duration_ms: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
	root_status: Schema.String,
})

/** An unset OTel status means no recorded error. It does not certify success. */
export function probeOutcome(
	comparison: ProbeComparison,
	sample: Pick<typeof ProbeSample.Type, "root_status" | "root_duration_ms">,
) {
	if (sample.root_status === "Error") return comparison.kind === "error" ? "affected" : undefined
	if (sample.root_status !== "Ok" && sample.root_status !== "Unset") return undefined
	return comparison.kind === "latency" && sample.root_duration_ms >= comparison.threshold_ms
		? "affected"
		: "reference"
}

export const ProbePair = Schema.Struct({
	reference: ProbeSample,
	affected: ProbeSample,
	argument_equal: Schema.Boolean,
})
export type ProbePair = typeof ProbePair.Type

export const ProbeVerification = Schema.Struct({
	...VerifyProbe.fields,
	pair: Schema.optionalKey(ProbePair),
	target: selection.target,
	parameter: selection.parameter,
	active: Schema.Boolean,
	status: Schema.Literals([
		"delivered",
		"awaiting_sdk",
		"unbound",
		"waiting_for_event",
		"ended_without_evidence",
	]),
	reporting_instances: Schema.Int,
	bound_instances: Schema.Int,
	truncated: Schema.Boolean,
	trace_id: Schema.NullOr(Schema.String),
	span_id: Schema.NullOr(Schema.String),
})
