/** One investigation row as the live shape syncs it, and the `V2Investigation` it decodes to. */
import type { V2Investigation } from "@maple/domain/http/v2"
import { InvestigationRowSchema, rowsToInvestigation } from "@maple/web-data/collections/investigations"
import { Option, Schema } from "effect"

export const ROW_ORG = "org_parity"
export const ROW_ID = "0199a061-0000-7000-8000-000000000001"

export const investigationRow = (overrides: Readonly<Record<string, unknown>>) => ({
	id: ROW_ID,
	org_id: ROW_ORG,
	status: "diagnosed",
	seeded_by: "system",
	subject_json: {
		type: "incident",
		incidentKind: "anomaly",
		incidentId: "0199a060-0000-7000-8000-000000000001",
	},
	snapshot_json: {
		title: "payment-svc p95 latency above baseline",
		scope: "payment-svc",
		status: "open",
		severity: "critical",
		facts: [],
		references: [],
		incidentStartedAt: "2026-10-01T10:10:00.000Z",
		incidentEndedAt: null,
	},
	report_json: {
		summary: "payment-svc 3.5.0 exhausts its connection pool.",
		suspectedCause: "The rollout halved the pool size.",
		severityAssessment: "critical",
		affectedScope: "POST /charge",
		evidence: [
			{
				traceIds: ["6843a8853182b32339b2dd5120d423f2"],
				logPatterns: [],
				relatedServices: ["checkout-api"],
				note: "Pool wait dominates.",
			},
		],
		suggestedActions: ["Roll payment-svc back to 3.4.1"],
		confidence: "high",
	},
	progress_json: null,
	severity: "critical",
	confidence: "high",
	model: "maple-triage",
	input_tokens: 10,
	output_tokens: 2,
	error: null,
	created_by: null,
	created_at: "2026-10-01T10:15:00.000Z",
	started_at: "2026-10-01T10:15:00.000Z",
	diagnosed_at: "2026-10-01T10:22:00.000Z",
	updated_at: "2026-10-01T10:22:00.000Z",
	...overrides,
})

/** The row with `overrides`, decoded; a fixture that does not decode is a broken test. */
export const rowInvestigation = (overrides: Readonly<Record<string, unknown>> = {}): V2Investigation =>
	Option.getOrThrow(
		Option.fromNullishOr(
			rowsToInvestigation(Schema.decodeSync(InvestigationRowSchema)(investigationRow(overrides))),
		),
	)
