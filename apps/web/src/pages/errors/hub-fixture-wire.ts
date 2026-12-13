/** The errors hub's wire fixtures: issues, warehouse rows and investigations, as the API answers them. */
import { floor } from "@maple/math"
import { encodePublicId, PublicIdPrefixes, V2ErrorIssue, V2Investigation } from "@maple/domain/http/v2"
import { Number as Num, BigInt as Big, DateTime, Array as Arr, Schema, String as Str } from "effect"

export const HUB_ORG = "org_parity"
export const HUB_NOW = Date.UTC(2026, 9, 1, 12)
export const HUB_WINDOW = { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" }

const decodeIssue = Schema.decodeUnknownSync(V2ErrorIssue)
const decodeInvestigation = Schema.decodeUnknownSync(V2Investigation)

const uuid = (n: number) => `018f2b3c-4d5e-6f70-8192-a3b4c5d6e7${Str.padStart(2, "0")(String(n))}`

const PUBLIC_ISSUE_IDS = [
	encodePublicId(PublicIdPrefixes.errorIssue, uuid(1)),
	encodePublicId(PublicIdPrefixes.errorIssue, uuid(2)),
	encodePublicId(PublicIdPrefixes.errorIssue, uuid(3)),
	encodePublicId(PublicIdPrefixes.errorIssue, uuid(4)),
] as const

const ASSIGNEE = {
	id: encodePublicId(PublicIdPrefixes.actor, uuid(20)),
	type: "user",
	user_id: "user_2abcDEF",
	agent_name: null,
	model: null,
	capabilities: [],
	last_active_at: null,
}

export const hubIssue = (index: number, overrides: Readonly<Record<string, unknown>> = {}): V2ErrorIssue =>
	decodeIssue({
		id: PUBLIC_ISSUE_IDS[Num.remainder(index, PUBLIC_ISSUE_IDS.length)],
		object: "error_issue",
		kind: "error",
		fingerprint_hash: String(Big.sum(12660752272409977512n, BigInt(index))),
		service_name: Num.remainder(index, 2) === 0 ? "payment-svc" : "checkout-api",
		exception_type: index === 1 ? "Error" : "ConnectionTimeout",
		exception_message:
			index === 1
				? "card declined by issuer\nat charge (pay.ts:12)"
				: "timed out acquiring a connection",
		error_label: "ConnectionTimeout",
		top_frame: "",
		workflow_state: index === 2 ? "in_progress" : "triage",
		priority: 1,
		severity: index === 3 ? null : index === 1 ? "high" : "critical",
		severity_source: "detector",
		source_ref: null,
		assigned_actor: index === 2 ? ASSIGNEE : null,
		lease_holder: null,
		lease_expires_at: null,
		claimed_at: null,
		notes: null,
		first_seen_at: "2026-09-20T10:00:00.000Z",
		last_seen_at: index === 3 ? "2026-09-01T08:00:00.000Z" : `2026-10-01T1${index}:44:00.000Z`,
		occurrence_count: Num.sum(12, Num.multiply(index, 40)),
		resolved_at: null,
		last_resolved_at: null,
		last_regressed_at: null,
		regression_count: 0,
		resolved_versions: [],
		snooze_until: null,
		archived_at: null,
		has_open_incident: index === 0,
		comment_count: index === 0 ? 3 : 0,
		open_pull_request_count: index === 2 ? 1 : 0,
		merged_pull_request_count: index === 2 ? 1 : 0,
		...overrides,
	})

export const HUB_ISSUES: ReadonlyArray<V2ErrorIssue> = Arr.map(Arr.range(0, 3), (index) => hubIssue(index))

export const issuePage = (
	data: ReadonlyArray<V2ErrorIssue>,
	nextCursor: string | null = null,
): { data: ReadonlyArray<V2ErrorIssue>; hasMore: boolean; nextCursor: string | null } => ({
	data,
	hasMore: nextCursor !== null,
	nextCursor,
})

export const HUB_SUMMARY = {
	totalErrors: 12_480,
	totalSpans: 1_204_000,
	errorRate: 1.04,
	affectedServicesCount: 2,
	affectedTracesCount: 380,
}

/** Window volume for the first three issues; the fourth went quiet. */
export const hubVolume = (issues: ReadonlyArray<V2ErrorIssue>) =>
	Arr.map(Arr.take(issues, 3), (issue, index) => ({
		fingerprintHash: issue.fingerprint_hash,
		errorLabel: issue.error_label,
		sampleMessage: issue.exception_message,
		count: Num.subtract(900, Num.multiply(index, 300)),
		affectedServicesCount: 1,
		firstSeen: DateTime.toDateUtc(DateTime.makeUnsafe("2026-09-30T12:00:00Z")),
		lastSeen: DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-01T11:44:00Z")),
	}))

const pad = (value: number) => Str.padStart(2, "0")(String(value))

/** Warehouse bucket `index`, 45 minutes apart from the window's start (UTC). */
const bucketAt = (index: number) => {
	const minutes = Num.sum(Num.multiply(12, 60), Num.multiply(index, 45))
	const day = minutes >= Num.multiply(24, 60) ? "2026-10-01" : "2026-09-30"
	const ofDay = Num.remainder(minutes, Num.multiply(24, 60))
	return `${day} ${pad(floor(Num.divideUnsafe(ofDay, 60)))}:${pad(Num.remainder(ofDay, 60))}:00`
}

/** The first issue surges into the window's end; the others hold steady. */
export const hubSpark = (issues: ReadonlyArray<V2ErrorIssue>) =>
	Arr.map(Arr.take(issues, 3), (issue, index) => ({
		fingerprintHash: issue.fingerprint_hash,
		points: Arr.map(Arr.range(0, 31), (bucket) => ({
			bucket: bucketAt(bucket),
			count:
				index === 0
					? bucket > 28
						? 120
						: 2
					: Num.sum(10, Num.remainder(Num.multiply(bucket, 7), 5)),
		})),
	}))

export const hubInvestigation = (issueId: string): V2Investigation =>
	decodeInvestigation({
		id: encodePublicId(PublicIdPrefixes.investigation, uuid(30)),
		object: "investigation",
		status: "diagnosed",
		subject: {
			type: "incident",
			incident_kind: "error",
			incident_id: encodePublicId(PublicIdPrefixes.errorIncident, uuid(31)),
			issue_id: issueId,
		},
		snapshot: {
			title: "Checkout timeout rate increased",
			scope: "checkout-api",
			status: "open",
			severity: "high",
			facts: [],
			references: [],
			incident_started_at: "2026-09-30T09:04:00.000Z",
			incident_ended_at: null,
		},
		report: null,
		progress: null,
		model: null,
		severity: "high",
		confidence: "high",
		seeded_by: "system",
		created_by: null,
		input_tokens: null,
		output_tokens: null,
		error: null,
		created_at: "2026-09-30T09:12:00.000Z",
		started_at: null,
		diagnosed_at: null,
		updated_at: "2026-09-30T09:12:42.000Z",
	})

export const HUB_INVESTIGATIONS: ReadonlyArray<V2Investigation> = [hubInvestigation(PUBLIC_ISSUE_IDS[1])]

export const HUB_SERVICE_COUNTS = [
	{ service_name: "payment-svc", open_count: 2 },
	{ service_name: "checkout-api", open_count: 2 },
]

export const HUB_ENVIRONMENTS = ["production", "staging"]

/** The issues' ids as decoded (what rows, selection and writes carry). */
export const ISSUE_IDS = [hubIssue(0).id, hubIssue(1).id, hubIssue(2).id, hubIssue(3).id] as const
