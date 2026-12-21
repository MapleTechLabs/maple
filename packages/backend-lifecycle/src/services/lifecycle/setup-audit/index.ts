// Audits an org's Maple setup and reports what is broken or missing. Pure and dependency-free so it
// runs identically in SetupAuditService (the API and the MCP tool) and in unit tests.
//
// Architecture: fetch-once → pure evaluation. One IO pass populates `SetupAuditInputs`; every check is
// a pure function over it. Checks share inputs heavily (alert rules + destinations feed four checks),
// and warehouse degradation becomes ONE decision instead of N: when `inputs.warehouse` is undefined,
// every `needsWarehouse` check emits `skip` and the report still returns the config findings.
//
// Severity is fixed per check, never computed inside `evaluate`. Conditional severity ("critical if
// referenced, warn otherwise") is a smell — split it into two checks or pick the honest one. The
// exceptions are tiered readings of one condition (TRC-02's rate; LOG-02's "no correlation at all"
// versus "mostly outside spans"): one check, whose evaluation names the tier it crossed.
//
// Checks deliberately NOT included, so nobody re-adds them: escalation policy disabled (defaults to
// false — would fire on nearly every org), AI triage disabled (opt-in by design), no scrape targets /
// no VCS repo / no integrations (absence of an optional feature is not a finding), destination never
// tested (delivery works fine without ever pressing Test), onboarding checklist incomplete (owned by
// the onboarding surface). A check that fires on every healthy org is noise, not an audit.

import { Number as Num } from "effect"
import type { AuditCheckResult, SetupAuditReport, SetupAuditSummary } from "@maple/domain/setup-audit"
import type { AuditCheck, SetupAuditInputs } from "./types"
import { withoutMapleServices } from "./classifiers"
import {
	alertingChecks,
	ingestionChecks,
	integrationChecks,
	notificationChecks,
	platformChecks,
} from "./checks-config"
import { attributeQualityChecks, ingestCoverageChecks, serviceMapChecks } from "./checks-telemetry"
import { traceCompletenessChecks } from "./checks-traces"

export type {
	AuditAlertDestination,
	AuditAlertRule,
	AuditAlertRuleState,
	AuditAttributeKey,
	AuditAttributeMapping,
	AuditCheck,
	AuditEvaluation,
	AuditLogCorrelation,
	AuditMetricLabelSeries,
	AuditServiceIdentity,
	AuditServiceOrigin,
	AuditServiceResourceKeys,
	AuditServiceUsage,
	AuditSpanNameTemplates,
	AuditSpanProfile,
	ConfigAuditInputs,
	SetupAuditInputs,
	TraceCompletenessInputs,
	WarehouseAuditInputs,
} from "./types"
export { quoteSafely } from "./helpers"
export {
	MAPLE_GENERATED_SERVICE_NAMES,
	MAPLE_INTEGRATION_SERVICE_PREFIXES,
	classifyLogCorrelation,
	classifyService,
	explodedMetricLabels,
	inventedKeyTwins,
	inventedResourceKeys,
	looksSensitive,
	sensitiveSpanKeys,
	withoutMapleServices,
} from "./classifiers"

export const SETUP_AUDIT_CHECKS: ReadonlyArray<AuditCheck> = [
	...alertingChecks,
	...notificationChecks,
	...ingestionChecks,
	...ingestCoverageChecks,
	...attributeQualityChecks,
	...serviceMapChecks,
	...traceCompletenessChecks,
	...platformChecks,
	...integrationChecks,
]

const emptySummary: SetupAuditSummary = { critical: 0, warn: 0, info: 0, pass: 0, skip: 0 }

/**
 * Evaluate every check against one input snapshot.
 *
 * Two short-circuits worth knowing about:
 *  - An org that has never received telemetry returns `no_data` with zero checks. Twenty failing
 *    checks against an org that hasn't connected yet is noise; the onboarding checklist owns that phase.
 *  - When the warehouse is unreachable, `needsWarehouse` checks report `skip` rather than failing the
 *    request, so the config half of the audit still lands.
 *
 * Telemetry checks see the snapshot without Maple-written services ({@link withoutMapleServices}).
 */
export function runSetupAudit(inputs: SetupAuditInputs): SetupAuditReport {
	const warehouseAvailable = inputs.warehouse !== undefined

	if (inputs.config.telemetry === "absent") {
		return {
			generatedAt: inputs.now,
			dataStatus: "no_data",
			warehouseAvailable,
			summary: emptySummary,
			checks: [],
			openRecommendationCount: inputs.config.openRecommendationCount,
		}
	}

	const checks: AuditCheckResult[] = []
	const summary = { ...emptySummary }
	// Maple-written services leave every per-service input once, here, rather than in each check.
	const scoped: SetupAuditInputs =
		inputs.warehouse === undefined
			? inputs
			: { ...inputs, warehouse: withoutMapleServices(inputs.warehouse) }

	for (const check of SETUP_AUDIT_CHECKS) {
		if (check.needsWarehouse === true && !warehouseAvailable) {
			summary.skip = Num.increment(summary.skip)
			checks.push({
				id: check.id,
				category: check.category,
				title: check.title,
				severity: check.severity,
				status: "skip",
				detail: "Requires telemetry data, which is currently unavailable.",
				affected: [],
				affectedCount: 0,
				fixHint: check.fixHint,
			})
			continue
		}

		const evaluation = check.evaluate(scoped)
		const severity = evaluation.severity ?? check.severity
		if (evaluation.status === "pass") summary.pass = Num.increment(summary.pass)
		else summary[severity] = Num.increment(summary[severity])

		checks.push({
			id: check.id,
			category: check.category,
			title: check.title,
			severity,
			status: evaluation.status,
			detail: evaluation.detail ?? null,
			affected: evaluation.affected ?? [],
			affectedCount: evaluation.affectedCount ?? evaluation.affected?.length ?? 0,
			fixHint: evaluation.fixHint ?? check.fixHint,
		})
	}

	return {
		generatedAt: inputs.now,
		dataStatus: "ok",
		warehouseAvailable,
		summary,
		checks,
		openRecommendationCount: inputs.config.openRecommendationCount,
	}
}
