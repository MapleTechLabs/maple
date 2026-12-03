/** The Setup health tab's fixtures: an audit with findings at each severity, passing and skipped checks. */
import { V2SetupAudit } from "@maple/domain/http/v2"
import { Schema } from "effect"

const check = (
	id: string,
	category: string,
	title: string,
	severity: "critical" | "warn" | "info",
	status: "fail" | "pass" | "skip",
	affected: ReadonlyArray<{ kind: string; id: string | null; name: string; note: string | null }> = [],
	affectedCount = affected.length,
) => ({
	object: "setup_audit_check",
	id,
	category,
	title,
	severity,
	status,
	detail: `${title}: detail.`,
	affected,
	affected_count: affectedCount,
	fix_hint: "Follow the setup guide.",
})

export const setupAudit = (
	options: Readonly<{ dataStatus?: "ok" | "no_data"; isClean?: boolean; telemetryChecks?: boolean }> = {},
) =>
	Schema.decodeUnknownSync(V2SetupAudit)({
		object: "setup_audit",
		generated_at: "2026-11-20T11:00:00.000Z",
		data_status: options.dataStatus ?? "ok",
		telemetry_checks_available: options.telemetryChecks ?? true,
		summary:
			options.isClean === true
				? { critical: 0, warn: 0, info: 0, pass: 2, skip: 0 }
				: { critical: 1, warn: 1, info: 1, pass: 2, skip: 1 },
		checks: [
			...(options.isClean === true
				? []
				: [
						check(
							"TRC-01",
							"traces",
							"Traces have complete parents",
							"critical",
							"fail",
							[
								{ kind: "service", id: "checkout", name: "checkout", note: null },
								{ kind: "service", id: "payments", name: "payments", note: "12% orphaned" },
							],
							5,
						),
						check("RES-02", "attributes", "Services set deployment.environment", "warn", "fail"),
						check("LOG-03", "ingestion", "Logs carry trace ids", "info", "fail"),
						check("TRC-04", "traces", "Spans have status codes", "warn", "skip"),
					]),
			check(
				"CFG-INTEG-02",
				"integrations",
				"Cloudflare datasets are collecting",
				"warn",
				"pass",
				[
					{
						kind: "integration",
						id: null,
						name: "firewall_events · example.com",
						note: "unavailable",
					},
				],
				2,
			),
			check("MET-01", "alerting", "Alerts have units", "info", "pass"),
		],
		open_recommendation_count: 3,
	})
