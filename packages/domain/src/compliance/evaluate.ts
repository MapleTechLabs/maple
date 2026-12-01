import { Array as Arr, Order, Schema } from "effect"
import { type ComplianceControl, type ComplianceFrameworkId, controlKey, controlsOf } from "./frameworks"
import {
	COMPLIANCE_RULES,
	type ComplianceRule,
	cisRecommendationOf,
	findingTypeMatches,
	securityHubControlMatches,
} from "./rules"
import type {
	ComplianceCoverageKey,
	ComplianceSeverity,
	ComplianceSignals,
	FindingSignal,
	PassedCheckSignal,
} from "./signals"

// Reads a framework's controls against the signals: failing when an open finding a rule maps to
// the control is there, passing when a passed check or a coverage key speaks for it, no evidence
// when the sources that could are not in place, and not covered when no signal maps to it.

export const ControlStatus = Schema.Literals(["passing", "failing", "no_evidence", "not_covered"])
export type ControlStatus = typeof ControlStatus.Type

export interface ControlEvaluation {
	readonly control: ComplianceControl
	readonly status: ControlStatus
	/** Open findings behind a failing control, most severe first. */
	readonly failing: ReadonlyArray<FindingSignal>
	/** Passed checks that speak for the control. */
	readonly passed: ReadonlyArray<PassedCheckSignal>
	/** Coverage in place that counts as evidence. */
	readonly coverage: ReadonlyArray<ComplianceCoverageKey>
	/** Coverage that would add evidence once in place. */
	readonly missing: ReadonlyArray<ComplianceCoverageKey>
	/** The rules that map signals to it. */
	readonly rules: ReadonlyArray<string>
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
const counts = (finding: FindingSignal): boolean => finding.severity !== "info"

const findingMatches = (rule: ComplianceRule, finding: FindingSignal): boolean => {
	switch (rule.match._tag) {
		case "finding":
			return findingTypeMatches(rule.match, finding)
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

export const evaluateControl = (
	control: ComplianceControl,
	signals: ComplianceSignals,
): ControlEvaluation => {
	const rules = rulesFor(control)
	const isCis = control.framework === "cis_aws"
	const failing = Arr.sort(
		Arr.filter(
			signals.findings,
			(finding) =>
				counts(finding) &&
				(namesCis(control, finding.relatedRequirements) ||
					Arr.some(rules, (rule) => findingMatches(rule, finding))),
		),
		bySeverity,
	)
	const passed = Arr.filter(
		signals.passedChecks,
		(check) =>
			namesCis(control, check.relatedRequirements) ||
			Arr.some(rules, (rule) => passedMatches(rule, check)),
	)
	const wanted = Arr.dedupe(
		Arr.appendAll(
			Arr.flatMap(rules, (rule) => (rule.coverage === null ? [] : [rule.coverage])),
			// CIS results come from Security Hub, but having it on is no evidence that one check passes.
			isCis ? ["securityhub_enabled" as const] : [],
		),
	)
	const present = new Set(signals.coverage)
	const coverage = Arr.filter(
		wanted,
		(key) => present.has(key) && !(isCis && key === "securityhub_enabled"),
	)
	const missing = Arr.filter(wanted, (key) => !present.has(key))
	const status: ControlStatus =
		rules.length === 0 && !isCis
			? "not_covered"
			: failing.length > 0
				? "failing"
				: passed.length > 0 || coverage.length > 0
					? "passing"
					: "no_evidence"
	return {
		control,
		status,
		failing,
		passed,
		coverage,
		missing,
		rules: Arr.map(rules, (rule) => rule.id),
	}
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
	readonly notCovered: number
}

export const tallyOf = (evaluations: ReadonlyArray<ControlEvaluation>): FrameworkTally => ({
	passing: Arr.filter(evaluations, (entry) => entry.status === "passing").length,
	failing: Arr.filter(evaluations, (entry) => entry.status === "failing").length,
	noEvidence: Arr.filter(evaluations, (entry) => entry.status === "no_evidence").length,
	notCovered: Arr.filter(evaluations, (entry) => entry.status === "not_covered").length,
})
