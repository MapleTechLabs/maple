import { Schema } from "effect"

/**
 * The Security Center's sources of findings. New sources go at the end: `cloud` and `devices`
 * only show in the MCP overview once the org has them set up.
 */
export const SECURITY_AREAS = ["code", "dependencies", "exposure", "runtimes", "cloud", "devices"] as const
export const SecurityAreaLiteral = Schema.Literals(SECURITY_AREAS)
export type SecurityArea = typeof SecurityAreaLiteral.Type

/** One scale across areas; `unknown` is an advisory without a score. */
export const SECURITY_SEVERITIES = ["critical", "high", "medium", "low", "informational", "unknown"] as const
export const SecuritySeverityLiteral = Schema.Literals(SECURITY_SEVERITIES)
export type SecuritySeverity = typeof SecuritySeverityLiteral.Type

/**
 * How an area stands: `findings` and `clear` were read; the rest say why there is nothing to read
 * (`not_enabled`, `not_connected`, `not_scanned` for a filtered repository never scanned or audited,
 * `no_data`), may not be read by this caller (`forbidden`) or failed (`unavailable`).
 */
export const SECURITY_AREA_STATES = [
	"findings",
	"clear",
	"not_enabled",
	"not_connected",
	"not_scanned",
	"no_data",
	"forbidden",
	"unavailable",
] as const
export const SecurityAreaStateLiteral = Schema.Literals(SECURITY_AREA_STATES)

/** A service a finding reaches in production: it runs the vulnerable code, or was probed. */
export const SecurityServiceRef = Schema.Struct({
	service: Schema.String,
	environment: Schema.String,
})

export const SecurityFindingRow = Schema.Struct({
	area: SecurityAreaLiteral,
	/** What `inspect_security_finding` takes: a code fingerprint, a dependency finding id, an advisory id, a cloud finding id or a CVE. */
	id: Schema.String,
	severity: SecuritySeverityLiteral,
	title: Schema.String,
	/** Repository and file, lockfile, service and path, or service and environment. */
	location: Schema.String,
	/** Triage state (`open`, `fixed`, `dismissed`, `accepted_risk`) or, for telemetry, what was observed. */
	status: Schema.String,
	/** The one thing to do or know next: the fix version, the verdict, the HTTP answer. */
	detail: Schema.String,
	/** Services the finding reaches in production, busiest first; empty when none is known to. */
	services: Schema.Array(SecurityServiceRef),
	/** ISO time last seen: the run, scan or request that last reported it. */
	lastSeen: Schema.NullOr(Schema.String),
})
export type SecurityFindingRow = typeof SecurityFindingRow.Type

/** One repository's place in the Security Center: what audits and scans it, and when each last ran. */
export const SecurityRepositoryCoverage = Schema.Struct({
	repository: Schema.String,
	/** False when this caller could not read the code audit (members, audit not enabled): `audit` is then unknown. */
	auditReadable: Schema.Boolean,
	/** Null when no code audit target is set up for it, or when `auditReadable` is false. */
	audit: Schema.NullOr(
		Schema.Struct({
			branch: Schema.String,
			enabled: Schema.Boolean,
			/** Null before its first run. */
			lastRunId: Schema.NullOr(Schema.String),
			lastRunStatus: Schema.NullOr(Schema.String),
			lastRunAt: Schema.NullOr(Schema.String),
			/** Why the latest run stopped short or failed. */
			lastRunStopReason: Schema.NullOr(Schema.String),
		}),
	),
	/** Null when the repository is not connected, so the dependency scanner cannot read it. */
	dependencyScan: Schema.NullOr(
		Schema.Struct({
			/** Null before its first scan. */
			status: Schema.NullOr(Schema.String),
			at: Schema.NullOr(Schema.String),
			commit: Schema.NullOr(Schema.String),
		}),
	),
})
export type SecurityRepositoryCoverage = typeof SecurityRepositoryCoverage.Type
