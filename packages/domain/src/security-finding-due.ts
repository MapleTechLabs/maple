import * as Num from "effect/Number"
import type {
	SecurityFindingDue,
	SecurityFindingDueDays,
	SecurityFindingStatus,
} from "./http/security-findings"
import type { SecuritySeverity } from "./mcp-outputs/security"

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** Days until a finding of this severity is due; informational and unknown findings have no deadline. */
export const dueDaysFor = (severity: SecuritySeverity, days: SecurityFindingDueDays): number | undefined => {
	switch (severity) {
		case "critical":
			return days.critical
		case "high":
			return days.high
		case "medium":
			return days.medium
		case "low":
			return days.low
		case "informational":
		case "unknown":
			return undefined
	}
}

/** A hand-set date wins; otherwise first seen plus the policy's days for the severity. */
export const dueOf = (
	finding: { readonly severity: SecuritySeverity; readonly firstSeenAt: number | null },
	manualDueAt: number | null,
	days: SecurityFindingDueDays,
): SecurityFindingDue | null => {
	if (manualDueAt !== null) return { at: manualDueAt, source: "manual" }
	const policyDays = dueDaysFor(finding.severity, days)
	if (finding.firstSeenAt === null || policyDays === undefined) return null
	return { at: Num.sum(finding.firstSeenAt, Num.multiply(policyDays, DAY_MS)), source: "policy" }
}

/** Only an open finding can be overdue: a fixed or dismissed one met its deadline. */
export const isOverdue = (
	status: SecurityFindingStatus,
	due: SecurityFindingDue | null,
	now: number,
): boolean => status === "open" && due !== null && due.at <= now
