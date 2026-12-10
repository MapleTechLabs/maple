import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { Schema } from "effect"
import { ComplianceFrameworkId } from "../compliance/frameworks"
import { CisEvidence, ControlStatus } from "../compliance/evaluate"
import {
	ComplianceCoverageKey,
	ComplianceEvidenceLink,
	ComplianceReadSource,
	ComplianceSeverity,
	ComplianceSignalSource,
} from "../compliance/signals"
import { AuditedRead } from "./audit-log"
import { SessionAuthorization } from "./current-tenant"
import { EndpointAccess, handlerChecks } from "./endpoint-access"
import { HttpTaggedError } from "./error-policy"
import { IntegrationsForbiddenError } from "./integrations"

// The Security hub's Compliance page: each framework's controls read against what Maple's sources
// report. Readiness, not an audit: a control's status is only as good as the signals behind it.

export class ComplianceFrameworkSummary extends Schema.Class<ComplianceFrameworkSummary>(
	"ComplianceFrameworkSummary",
)({
	id: ComplianceFrameworkId,
	name: Schema.String,
	version: Schema.String,
	description: Schema.String,
	passing: Schema.Number,
	failing: Schema.Number,
	noEvidence: Schema.Number,
	/** Controls a failed source read leaves undecided. */
	unknown: Schema.Number,
	notCovered: Schema.Number,
	total: Schema.Number,
}) {}

/** A source or setting that counts as evidence, and whether it is in place. */
export class ComplianceCoverage extends Schema.Class<ComplianceCoverage>("ComplianceCoverage")({
	key: ComplianceCoverageKey,
	present: Schema.Boolean,
	/** What it says when present, or what to set up when not. */
	label: Schema.String,
	/** Supports the control but never makes it pass on its own. */
	supporting: Schema.optionalKey(Schema.Boolean),
}) {}

export class ComplianceSummaryResponse extends Schema.Class<ComplianceSummaryResponse>(
	"ComplianceSummaryResponse",
)({
	frameworks: Schema.Array(ComplianceFrameworkSummary),
	coverage: Schema.Array(ComplianceCoverage),
	/** Sources that could not be read this time; controls they feed read unknown unless failing. */
	unavailable: Schema.Array(ComplianceReadSource),
	/** Why CIS AWS shows the evidence it does. */
	cisEvidence: CisEvidence,
	evaluatedAt: Schema.Number,
}) {}

/** An open finding behind a failing control. */
export class ComplianceFindingEvidence extends Schema.Class<ComplianceFindingEvidence>(
	"ComplianceFindingEvidence",
)({
	source: ComplianceSignalSource,
	id: Schema.String,
	type: Schema.String,
	title: Schema.String,
	severity: ComplianceSeverity,
	link: ComplianceEvidenceLink,
}) {}

export class CompliancePassedCheck extends Schema.Class<CompliancePassedCheck>("CompliancePassedCheck")({
	/** Security Hub's control id, like `IAM.6`. */
	securityControlId: Schema.String,
	/** Resources it passed on. */
	checks: Schema.Number,
}) {}

export class ComplianceControlResult extends Schema.Class<ComplianceControlResult>("ComplianceControlResult")(
	{
		id: Schema.String,
		name: Schema.String,
		description: Schema.String,
		status: ControlStatus,
		/** Open findings behind it; `failing` lists the most severe of them. */
		failingCount: Schema.Number,
		failing: Schema.Array(ComplianceFindingEvidence),
		passed: Schema.Array(CompliancePassedCheck),
		/** Coverage that speaks for it, in place or missing. */
		coverage: Schema.Array(ComplianceCoverage),
		/** Sources feeding it that could not be read; set when the status is unknown. */
		unavailable: Schema.Array(ComplianceReadSource),
	},
) {}

export class ComplianceControlsResponse extends Schema.Class<ComplianceControlsResponse>(
	"ComplianceControlsResponse",
)({
	framework: ComplianceFrameworkSummary,
	controls: Schema.Array(ComplianceControlResult),
	unavailable: Schema.Array(ComplianceReadSource),
	cisEvidence: CisEvidence,
	evaluatedAt: Schema.Number,
}) {}

export const ComplianceFrameworkQuery = Schema.Struct({ framework: ComplianceFrameworkId })

/** The org is not in the `securityPosture` rollout. */
export class ComplianceDisabledError extends HttpTaggedError<ComplianceDisabledError>()(
	"@maple/http/errors/ComplianceDisabledError",
	{ message: Schema.String },
	{
		status: 403,
		code: "compliance_disabled",
		title: "Compliance is not enabled",
		retry: "never",
		recovery: "contact_support",
		exposure: "public_message",
	},
) {}

export class CompliancePersistenceError extends HttpTaggedError<CompliancePersistenceError>()(
	"@maple/http/errors/CompliancePersistenceError",
	/** `cause` names the failure behind it (its tag), never its details. */
	{ message: Schema.String, cause: Schema.optionalKey(Schema.String) },
	{
		status: 503,
		code: "compliance_unavailable",
		title: "Compliance is temporarily unavailable",
		message: "Compliance readiness is temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

const errors = [ComplianceDisabledError, CompliancePersistenceError, IntegrationsForbiddenError]

export class ComplianceApiGroup extends HttpApiGroup.make("compliance")
	.add(
		HttpApiEndpoint.get("summary", "/summary", {
			success: ComplianceSummaryResponse,
			error: errors,
		}),
	)
	.add(
		HttpApiEndpoint.get("controls", "/controls", {
			query: ComplianceFrameworkQuery,
			success: ComplianceControlsResponse,
			error: errors,
		}),
	)
	.add(
		HttpApiEndpoint.get("exportCsv", "/controls.csv", {
			query: ComplianceFrameworkQuery,
			success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/csv" })),
			error: errors,
		}),
	)
	.prefix("/internal/compliance")
	.middleware(SessionAuthorization)
	// Finding titles and resource names from every security source, for `security:manage` holders.
	.annotate(AuditedRead, "telemetry.read")
	.annotate(EndpointAccess, handlerChecks("security:manage")) {}
