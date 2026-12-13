import { Number as Num, Array as Arr, Order, Schema } from "effect"
import { type ComplianceControl, type ComplianceFrameworkId, controlKey, controlsOf } from "./frameworks"
import {
	COMPLIANCE_RULES,
	type ComplianceRule,
	cisRecommendationOf,
	findingTypeMatches,
	namesEarlierCis,
	securityHubControlMatches,
} from "./rules"
import {
	type ComplianceCoverageKey,
	type ComplianceReadSource,
	type ComplianceSeverity,
	type ComplianceSignals,
	type FailureCount,
	type FindingSignal,
	type PassedCheckSignal,
	READ_SOURCE_OF_COVERAGE,
	READ_SOURCE_OF_SIGNAL,
} from "./signals"

// Reads a framework's controls against the signals: failing when an open finding a rule maps to
// the control is there, passing when a passed check or a coverage key speaks for it, no evidence
// when the sources that could are not in place, unknown when a source that feeds it could not be
// read, and not covered when no signal maps to it.

export const ControlStatus = Schema.Literals(["passing", "failing", "no_evidence", "unknown", "not_covered"])
export type ControlStatus = typeof ControlStatus.Type

export interface ControlEvaluation {
	readonly control: ComplianceControl
	readonly status: ControlStatus
	/** Every open finding behind a failing control. */
	readonly failingCount: number
	/** The listed open findings behind it, most severe first. */
	readonly failing: ReadonlyArray<FindingSignal>
	/** Passed checks that speak for the control. */
	readonly passed: ReadonlyArray<PassedCheckSignal>
	/** Coverage in place that counts as evidence. */
	readonly coverage: ReadonlyArray<ComplianceCoverageKey>
	/** Coverage in place that supports the control but cannot pass it alone. */
	readonly supporting: ReadonlyArray<ComplianceCoverageKey>
	/** Coverage that would add evidence once in place. */
	readonly missing: ReadonlyArray<ComplianceCoverageKey>
	/** The rules that map signals to it. */
	readonly rules: ReadonlyArray<string>
	/** Reads that feed it and failed this time. */
	readonly unavailable: ReadonlyArray<ComplianceReadSource>
}

const SEVERITY_RANK = {
	critical: 0,
	high: 1,
	medium: 2,
	low: 3,
	info: 4,
} as const satisfies Record<ComplianceSeverity, number>

const bySeverity = Order.mapInput(Order.Number, (finding: FindingSignal) => SEVERITY_RANK[finding.severity])

/** Informational findings say something happened, not that a control is failing. */
const counts = (finding: { readonly severity: ComplianceSeverity }): boolean => finding.severity !== "info"

type Matchable = Pick<FindingSignal, "source" | "securityControlId"> & { readonly type: string | null }

const findingMatches = (rule: ComplianceRule, finding: Matchable): boolean => {
	switch (rule.match._tag) {
		case "finding":
			return finding.type === null
				? rule.match.source === finding.source &&
						rule.match.prefixes === undefined &&
						rule.match.categories === undefined
				: findingTypeMatches(rule.match, { source: finding.source, type: finding.type })
		case "securityhub_control":
			return (
				finding.source === "securityhub" &&
				finding.securityControlId !== null &&
				securityHubControlMatches(rule.match.controls, finding.securityControlId)
			)
		case "coverage":
			return false
	}
}

const passedMatches = (rule: ComplianceRule, check: PassedCheckSignal): boolean =>
	rule.match._tag === "securityhub_control" &&
	securityHubControlMatches(rule.match.controls, check.securityControlId)

const namesCis = (control: ComplianceControl, requirements: ReadonlyArray<string>): boolean =>
	control.framework === "cis_aws" &&
	Arr.some(requirements, (requirement) => cisRecommendationOf(requirement) === control.id)

/** The rules that name a control. */
export const rulesFor = (control: ComplianceControl): ReadonlyArray<ComplianceRule> => {
	const key = controlKey(control)
	return Arr.filter(COMPLIANCE_RULES, (rule) => rule.controls.includes(key))
}

/** The reads a control's rules draw on: CIS results come from Security Hub. */
const readSourcesOf = (
	control: ComplianceControl,
	rules: ReadonlyArray<ComplianceRule>,
): ReadonlyArray<ComplianceReadSource> =>
	Arr.dedupe([
		...(control.framework === "cis_aws" ? ["cloud" as const] : []),
		...Arr.flatMap(rules, (rule): ReadonlyArray<ComplianceReadSource> => [
			...(rule.match._tag === "finding" ? [READ_SOURCE_OF_SIGNAL[rule.match.source]] : []),
			...(rule.match._tag === "securityhub_control" ? ["cloud" as const] : []),
			...(rule.coverage === null ? [] : [READ_SOURCE_OF_COVERAGE[rule.coverage]]),
		]),
	])

export const evaluateControl = (
	control: ComplianceControl,
	signals: ComplianceSignals,
): ControlEvaluation => {
	const rules = rulesFor(control)
	const isCis = control.framework === "cis_aws"
	const speaksFor = (finding: Matchable & Pick<FindingSignal, "relatedRequirements" | "severity">) =>
		counts(finding) &&
		(namesCis(control, finding.relatedRequirements) ||
			Arr.some(rules, (rule) => findingMatches(rule, finding)))
	const failingCount = Arr.reduce(
		Arr.filter(signals.failures, (failure: FailureCount) => speaksFor(failure)),
		0,
		(total, failure) => Num.sum(total, failure.count),
	)
	const failing = Arr.sort(Arr.filter(signals.findings, speaksFor), bySeverity)
	const passed = Arr.filter(
		signals.passedChecks,
		(check) =>
			namesCis(control, check.relatedRequirements) ||
			Arr.some(rules, (rule) => passedMatches(rule, check)),
	)
	const keysOf = (from: ReadonlyArray<ComplianceRule>) =>
		Arr.flatMap(from, (rule) => (rule.coverage === null ? [] : [rule.coverage]))
	const deciding = new Set(keysOf(Arr.filter(rules, (rule) => rule.supporting !== true)))
	const wanted = Arr.dedupe(
		Arr.appendAll(
			keysOf(rules),
			// CIS results come from Security Hub, but having it on is no evidence that one check passes.
			isCis ? ["securityhub_enabled" as const] : [],
		),
	)
	const present = new Set(signals.coverage)
	// CIS lists Security Hub as support only: no rule lets it decide a recommendation.
	const decides = (key: ComplianceCoverageKey) => deciding.has(key)
	const coverage = Arr.filter(wanted, (key) => present.has(key) && decides(key))
	const supporting = Arr.filter(wanted, (key) => present.has(key) && !decides(key))
	const missing = Arr.filter(wanted, (key) => !present.has(key))
	const failed = new Set(signals.unavailable)
	const unavailable = Arr.filter(readSourcesOf(control, rules), (source) => failed.has(source))
	// A failure stands whatever else was read; a pass or no evidence might not have.
	const status: ControlStatus =
		rules.length === 0 && !isCis
			? "not_covered"
			: failingCount > 0
				? "failing"
				: unavailable.length > 0
					? "unknown"
					: passed.length > 0 || coverage.length > 0
						? "passing"
						: "no_evidence"
	return {
		control,
		status,
		failingCount,
		failing,
		passed,
		coverage,
		supporting,
		missing,
		rules: Arr.map(rules, (rule) => rule.id),
		unavailable,
	}
}

/**
 * Why CIS AWS may show no evidence: `found` when some result names a v3.0.0 recommendation;
 * else whether only earlier CIS versions report, or no consolidated control results arrive at all.
 */
export const CisEvidence = Schema.Literals([
	"found",
	"earlier_versions_only",
	"no_control_results",
	"not_enabled",
])
export type CisEvidence = typeof CisEvidence.Type

export const cisEvidenceOf = (signals: ComplianceSignals): CisEvidence => {
	const securityHub = Arr.filter(signals.failures, (failure) => failure.source === "securityhub")
	const requirements = Arr.appendAll(
		Arr.flatMap(securityHub, (failure) => failure.relatedRequirements),
		Arr.flatMap(signals.passedChecks, (check) => check.relatedRequirements),
	)
	if (Arr.some(requirements, (requirement) => cisRecommendationOf(requirement) !== undefined))
		return "found"
	const earlier =
		Arr.some(requirements, namesEarlierCis) ||
		Arr.some(securityHub, (failure) => failure.type !== null && namesEarlierCis(failure.type))
	if (earlier) return "earlier_versions_only"
	const controlResults =
		signals.passedChecks.length > 0 ||
		Arr.some(securityHub, (failure) => failure.securityControlId !== null)
	return controlResults ? "not_enabled" : "no_control_results"
}

export const evaluateFramework = (
	framework: ComplianceFrameworkId,
	signals: ComplianceSignals,
): ReadonlyArray<ControlEvaluation> =>
	Arr.map(controlsOf(framework), (control) => evaluateControl(control, signals))

export interface FrameworkTally {
	readonly passing: number
	readonly failing: number
	readonly noEvidence: number
	readonly unknown: number
	readonly notCovered: number
}

export const tallyOf = (evaluations: ReadonlyArray<ControlEvaluation>): FrameworkTally => ({
	passing: Arr.filter(evaluations, (entry) => entry.status === "passing").length,
	failing: Arr.filter(evaluations, (entry) => entry.status === "failing").length,
	noEvidence: Arr.filter(evaluations, (entry) => entry.status === "no_evidence").length,
	unknown: Arr.filter(evaluations, (entry) => entry.status === "unknown").length,
	notCovered: Arr.filter(evaluations, (entry) => entry.status === "not_covered").length,
})
