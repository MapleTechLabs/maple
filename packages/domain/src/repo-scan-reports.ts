/**
 * The two scanner commands the repository sandbox runs, and the parsers for what they print.
 *
 * Shared by the api's scanner and the sandbox image check (`apps/sandbox/scripts/verify-image.ts`).
 * Both run through `RepoSandboxService.report`, so they inherit the sandbox's posture: the
 * unprivileged account, a read-only checkout, no network. Every value reaches the shell as a
 * positional argument, never inside the script.
 */
import type { RepoScanSecretMode, RepoScanSeverity } from "./repo-scan"
import { Array as Arr, DateTime, Effect, Option, Schema, String as Str } from "effect"

export class RepoScanReportError extends Schema.TaggedError<RepoScanReportError>()(
	"@maple/repo-scan/RepoScanReportError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

/** Findings one scanner may report per scan; past it the scan says it was cut. */
export const MAX_FINDINGS_PER_KIND = 2000

/** Gitleaks skips files larger than this, in megabytes. */
const GITLEAKS_MAX_TARGET_MB = 5

/**
 * gitleaks over the checkout's history. `$1` is the last scanned commit (empty for none), `$2` the
 * seconds gitleaks may run. History is read from `$1` onward only when that commit is present;
 * otherwise (first scan, or a mirror without it) the whole history of HEAD. The first line names
 * which, the rest is gitleaks' JSON report with `Secret` and `Match` removed before it leaves.
 */
export const GITLEAKS_SCRIPT = Arr.join(
	[
		`if [ -n "$1" ] && git cat-file -e "$1^{commit}" 2>/dev/null; then range="$1..HEAD"; mode=incremental; else range=HEAD; mode=full; fi`,
		`r="$HOME/gitleaks.json"`,
		`gitleaks git --redact --no-banner --no-color --log-level error --exit-code 0 --timeout "$2" --max-target-megabytes ${GITLEAKS_MAX_TARGET_MB} --report-format json --report-path "$r" --log-opts "$range" . >&2 || exit $?`,
		`echo "$mode"`,
		`jq -c 'map(del(.Secret, .Match))' "$r"`,
	],
	"\n",
)

/**
 * `trivy config` over the checked-out tree, fully offline: the checks are the ones the pinned
 * binary embeds (`--skip-check-update`), and no version check or telemetry is sent. Prints Trivy's
 * JSON report with passing results and the source lines (`CauseMetadata.Code`) dropped.
 */
export const TRIVY_SCRIPT = Arr.join(
	[
		`r="$HOME/trivy.json"`,
		`trivy config --quiet --skip-check-update --skip-version-check --disable-telemetry --cache-dir "$HOME/.cache/trivy" --timeout "$1s" --format json --exit-code 0 --output "$r" . >&2 || exit $?`,
		`jq -c '.Results |= ((. // []) | map(select((.Misconfigurations // []) | length > 0) | .Misconfigurations |= map(select(.Status == "FAIL") | del(.CauseMetadata.Code))))' "$r"`,
	],
	"\n",
)

// gitleaks' JSON report (`report.Finding`). `Secret` and `Match` are deliberately absent: decoding
// drops unknown keys, so a value that escaped `--redact` never reaches a row.
const GitleaksFinding = Schema.Struct({
	RuleID: Schema.String,
	Description: Schema.optionalKey(Schema.String),
	StartLine: Schema.optionalKey(Schema.Number),
	EndLine: Schema.optionalKey(Schema.Number),
	File: Schema.String,
	Commit: Schema.optionalKey(Schema.String),
	Date: Schema.optionalKey(Schema.String),
	Fingerprint: Schema.optionalKey(Schema.String),
})
const GitleaksReport = Schema.fromJsonString(Schema.Array(GitleaksFinding))

// Trivy's JSON report, the misconfiguration part.
const TrivyMisconfiguration = Schema.Struct({
	ID: Schema.String,
	AVDID: Schema.optionalKey(Schema.String),
	Title: Schema.optionalKey(Schema.String),
	Description: Schema.optionalKey(Schema.String),
	Message: Schema.optionalKey(Schema.String),
	Resolution: Schema.optionalKey(Schema.String),
	Severity: Schema.optionalKey(Schema.String),
	PrimaryURL: Schema.optionalKey(Schema.String),
	Status: Schema.optionalKey(Schema.String),
	CauseMetadata: Schema.optionalKey(
		Schema.Struct({
			Resource: Schema.optionalKey(Schema.String),
			StartLine: Schema.optionalKey(Schema.Number),
			EndLine: Schema.optionalKey(Schema.Number),
		}),
	),
})
const TrivyResult = Schema.Struct({
	Target: Schema.String,
	Type: Schema.optionalKey(Schema.String),
	Misconfigurations: Schema.optionalKey(Schema.NullOr(Schema.Array(TrivyMisconfiguration))),
})
const TrivyReport = Schema.fromJsonString(
	Schema.Struct({ Results: Schema.optionalKey(Schema.NullOr(Schema.Array(TrivyResult))) }),
)

const SHA = /^[0-9a-f]{40}$/u

/** One secret as stored: where it was committed, never what it is. */
export interface SecretResult {
	readonly ruleId: string
	readonly description: string | null
	readonly severity: RepoScanSeverity
	readonly filePath: string
	readonly startLine: number | null
	readonly endLine: number | null
	readonly commitSha: string | null
	readonly authoredAt: number | null
	readonly fingerprint: string
}

export interface MisconfigurationResult {
	readonly ruleId: string
	readonly title: string
	readonly description: string | null
	readonly severity: RepoScanSeverity
	readonly filePath: string
	readonly startLine: number | null
	readonly endLine: number | null
	readonly resolution: string | null
	readonly resourceType: string | null
	readonly resource: string | null
	readonly primaryUrl: string | null
}

export interface SecretReport {
	readonly mode: RepoScanSecretMode
	readonly findings: ReadonlyArray<SecretResult>
	/** How many gitleaks reported, before the cap. */
	readonly total: number
}

export interface MisconfigurationReport {
	readonly findings: ReadonlyArray<MisconfigurationResult>
	readonly total: number
}

/**
 * Rules whose match is a credential a provider issues and can revoke: critical. Everything else
 * gitleaks finds (generic keys, high-entropy strings) is high.
 */
const LIVE_CREDENTIAL_RULES: ReadonlySet<string> = new Set([
	"aws-access-token",
	"gcp-api-key",
	"github-pat",
	"github-fine-grained-pat",
	"github-app-token",
	"github-oauth",
	"github-refresh-token",
	"gitlab-pat",
	"private-key",
	"slack-bot-token",
	"slack-user-token",
	"slack-app-token",
	"stripe-access-token",
	"openai-api-key",
	"anthropic-api-key",
	"anthropic-admin-api-key",
	"npm-access-token",
	"pypi-upload-token",
	"azure-ad-client-secret",
	"cloudflare-api-key",
	"cloudflare-global-api-key",
	"heroku-api-key",
	"heroku-api-key-v2",
	"twilio-api-key",
	"sendgrid-api-token",
])

export const secretSeverity = (ruleId: string): RepoScanSeverity =>
	LIVE_CREDENTIAL_RULES.has(ruleId) ? "critical" : "high"

/** Trivy writes `CRITICAL`, `HIGH`, `MEDIUM`, `LOW` or `UNKNOWN`. */
export const trivySeverity = (value: string | undefined): RepoScanSeverity => {
	switch (Str.toLowerCase(value ?? "")) {
		case "critical":
			return "critical"
		case "high":
			return "high"
		case "medium":
			return "medium"
		case "low":
			return "low"
		default:
			return "unknown"
	}
}

const positiveLine = (value: number | undefined): number | null =>
	value === undefined || !Number.isInteger(value) || value < 1 ? null : value

const nonEmpty = (value: string | undefined): string | null =>
	value === undefined || Str.trim(value) === "" ? null : value

const parseTime = (value: string | undefined): number | null => {
	if (value === undefined) return null
	// gitleaks writes RFC 3339 with a zone (`2026-12-01T18:10:32Z`); anything else is dropped.
	return Option.getOrNull(Option.map(DateTime.make(value), DateTime.toEpochMillis))
}

const reportError = (message: string) => (cause: unknown) => new RepoScanReportError({ message, cause })

/** The gitleaks script's stdout: the mode line, then the report. */
export const parseSecretReport = Effect.fn("RepoScan.parseSecretReport")(function* (stdout: string) {
	const newline = Option.getOrElse(Str.indexOf("\n")(stdout), () => -1)
	const modeLine = Str.trim(newline < 0 ? stdout : Str.slice(0, newline)(stdout))
	if (modeLine !== "full" && modeLine !== "incremental")
		return yield* new RepoScanReportError({ message: "The secret scan printed no mode line" })
	const body = Str.trim(newline < 0 ? "" : Str.slice(newline + 1)(stdout))
	const rows = yield* Schema.decodeEffect(GitleaksReport)(body === "" ? "[]" : body).pipe(
		Effect.mapError(reportError("The secret scan report could not be read")),
	)
	const findings = Arr.map(rows, (row): SecretResult => ({
		ruleId: row.RuleID,
		description: nonEmpty(row.Description),
		severity: secretSeverity(row.RuleID),
		filePath: row.File,
		startLine: positiveLine(row.StartLine),
		endLine: positiveLine(row.EndLine),
		commitSha: row.Commit !== undefined && SHA.test(row.Commit) ? row.Commit : null,
		authoredAt: parseTime(row.Date),
		// gitleaks' own fingerprint; rebuilt from the parts it is made of when missing.
		fingerprint:
			nonEmpty(row.Fingerprint) ??
			Arr.join([row.Commit ?? "", row.File, row.RuleID, String(row.StartLine ?? 0)], ":"),
	}))
	return {
		mode: modeLine,
		findings: findings.slice(0, MAX_FINDINGS_PER_KIND),
		total: findings.length,
	} satisfies SecretReport
})

/** The Trivy script's stdout: Trivy's report. Only failed checks become findings. */
export const parseMisconfigurationReport = Effect.fn("RepoScan.parseMisconfigurationReport")(function* (
	stdout: string,
) {
	const report = yield* Schema.decodeEffect(TrivyReport)(Str.trim(stdout)).pipe(
		Effect.mapError(reportError("The misconfiguration report could not be read")),
	)
	const findings = Arr.flatMap(report.Results ?? [], (result) =>
		Arr.flatMap(result.Misconfigurations ?? [], (check): ReadonlyArray<MisconfigurationResult> => {
			if (check.Status !== undefined && check.Status !== "FAIL") return []
			const cause = check.CauseMetadata
			return [
				{
					ruleId: check.ID,
					title: nonEmpty(check.Title) ?? nonEmpty(check.Message) ?? check.ID,
					description: nonEmpty(check.Message) ?? nonEmpty(check.Description),
					severity: trivySeverity(check.Severity),
					filePath: result.Target,
					startLine: positiveLine(cause?.StartLine),
					endLine: positiveLine(cause?.EndLine),
					resolution: nonEmpty(check.Resolution),
					resourceType: nonEmpty(result.Type),
					resource: nonEmpty(cause?.Resource),
					primaryUrl: nonEmpty(check.PrimaryURL),
				},
			]
		}),
	)
	return {
		findings: findings.slice(0, MAX_FINDINGS_PER_KIND),
		total: findings.length,
	} satisfies MisconfigurationReport
})
