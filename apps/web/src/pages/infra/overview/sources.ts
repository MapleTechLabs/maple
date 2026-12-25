/** The overview's sources and what each one's read reports: its health, headline and findings. */
import { AWS_INFRA_KIND_IDS } from "@maple/domain/aws-infra"
import { GCP_INFRA_SERVICE_IDS } from "@maple/domain/gcp-infra"
import { Array as Arr, Schema } from "effect"

export const SOURCE_IDS = [
	"hosts",
	"containers",
	"kubernetes",
	"cloudflare",
	"planetscale",
	"railway",
	"vercel",
	"supabase",
	"gcp",
	"aws",
] as const
export const SourceId = Schema.Literals(SOURCE_IDS)
export type SourceId = typeof SourceId.Type

const FleetScope = Schema.Literals(["saturated", "elevated", "stale"])
const GcpService = Schema.Literals(GCP_INFRA_SERVICE_IDS)

export const FindingTarget = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("hosts"), scope: FleetScope }),
	Schema.Struct({ kind: Schema.Literal("host"), hostName: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("containers"), scope: FleetScope }),
	Schema.Struct({
		kind: Schema.Literal("pods"),
		scope: Schema.Literals(["saturated", "elevated", "unbounded"]),
	}),
	Schema.Struct({ kind: Schema.Literal("zone"), zoneName: Schema.String }),
	Schema.Struct({
		kind: Schema.Literal("railway"),
		serviceId: Schema.String,
		environmentId: Schema.String,
	}),
	Schema.Struct({ kind: Schema.Literal("vercel"), projectId: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("supabase"), projectRef: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("planetscale"), database: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("gcp"), service: GcpService, keys: Schema.Array(Schema.String) }),
	Schema.Struct({ kind: Schema.Literal("gcpService"), service: GcpService }),
	/** The source's own list, for the findings past the cap. */
	Schema.Struct({ kind: Schema.Literal("source"), source: SourceId }),
	Schema.Struct({
		kind: Schema.Literal("aws"),
		resourceKind: Schema.Literals(AWS_INFRA_KIND_IDS),
		name: Schema.String,
		cluster: Schema.String,
		region: Schema.String,
		account: Schema.String,
	}),
])
export type FindingTarget = typeof FindingTarget.Type

export const Finding = Schema.Struct({
	key: Schema.String,
	source: SourceId,
	tone: Schema.Literals(["crit", "warn", "stale"]),
	title: Schema.String,
	subject: Schema.optionalKey(Schema.String),
	detail: Schema.String,
	target: FindingTarget,
})
export type Finding = typeof Finding.Type

/** Rows a single source contributes before it summarizes the rest into one line. */
export const MAX_FINDINGS_PER_SOURCE = 3

/** The first findings, then one line for the rest: a cut list must not read as a complete one. */
export const cappedFindings = (
	findings: ReadonlyArray<Finding>,
	source: SourceId,
): ReadonlyArray<Finding> => {
	const rest = findings.slice(MAX_FINDINGS_PER_SOURCE)
	return rest.length === 0
		? findings
		: [
				...findings.slice(0, MAX_FINDINGS_PER_SOURCE),
				{
					key: `${source}:rest`,
					source,
					tone: Arr.some(rest, (finding) => finding.tone === "crit") ? "crit" : "warn",
					title: `${rest.length} more needing a look`,
					detail: "Open the list to see them all",
					target: { kind: "source", source },
				},
			]
}

export const HealthSegment = Schema.Struct({
	key: Schema.Literals(["ok", "elevated", "saturated", "unbounded", "idle"]),
	count: Schema.Number,
})
export type HealthSegment = typeof HealthSegment.Type

export const SourceSummary = Schema.Struct({
	resources: Schema.String,
	segments: Schema.Array(HealthSegment),
	headline: Schema.String,
	headlineTone: Schema.Literals(["neutral", "warn", "crit"]),
	findings: Schema.Array(Finding),
})
export type SourceSummary = typeof SourceSummary.Type

/** One source's read: its summary, `null` when it answered with nothing readable. */
export const SourceReading = Schema.Struct({
	summary: Schema.NullOr(SourceSummary),
})
export type SourceReading = typeof SourceReading.Type
