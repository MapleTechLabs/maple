/**
 * The two scanner commands the repository sandbox runs, and the parsers for what they print.
 *
 * Shared by the api's scanner and the sandbox image check (`apps/sandbox/scripts/verify-image.ts`).
 * Both run through `RepoSandboxService.report`, so they inherit the sandbox's posture: the
 * unprivileged account, a read-only checkout, no network. Every value reaches the shell as a
 * positional argument, never inside the script.
 */
import type { RepoScanSecretMode, RepoScanSeverity } from "./repo-scan"
import { Number as Num, Array as Arr, DateTime, Effect, Option, Schema, String as Str } from "effect"

export class RepoScanReportError extends Schema.TaggedError<RepoScanReportError>()(
	"@maple/repo-scan/RepoScanReportError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

/** Findings one scanner may report per scan; past it the scan says it was cut. */
export const MAX_FINDINGS_PER_KIND = 2000

/** Gitleaks skips files larger than this, in megabytes. */
const GITLEAKS_MAX_TARGET_MB = 5

/**
 * The scanners' own configuration, baked into the sandbox image (`apps/sandbox/image/Dockerfile`).
 * The scanned repository's `.gitleaks.toml`, `.gitleaksignore`, `trivy.yaml` and `.trivyignore`
 * are never read, so a repository cannot switch its own detection off. Inline `gitleaks:allow`
 * and `trivy:ignore` comments are still honored.
 */
export const SCANNER_CONFIG_DIR = "/usr/local/share/maple/scan"
export const GITLEAKS_CONFIG_PATH = `${SCANNER_CONFIG_DIR}/gitleaks.toml`
/** An empty directory for `--gitleaks-ignore-path`; the script also scans the git directory (below). */
export const GITLEAKS_IGNORE_DIR = `${SCANNER_CONFIG_DIR}/no-ignore`
export const TRIVY_CONFIG_PATH = `${SCANNER_CONFIG_DIR}/trivy.yaml`

/** The exit code the gitleaks script uses when gitleaks ran out of time and found what it could. */
export const SCAN_TIMED_OUT_EXIT = 124

/**
 * gitleaks over the checkout's history. `$1` is the last scanned commit (empty for none), `$2` the
 * seconds gitleaks may run. History is read from `$1` onward only when that commit is present;
 * otherwise (first scan, or a mirror without it) the whole history of HEAD. The first line names
 * the mode and whether gitleaks finished (`complete`) or ran out of time (`timed_out`, with what it
 * found so far). The second is `{total, findings}`: the first findings with `Secret` and `Match`
 * removed before they leave, and how many gitleaks reported.
 */
export const GITLEAKS_SCRIPT = Arr.join(
	[
		`if [ -n "$1" ] && git cat-file -e "$1^{commit}" 2>/dev/null; then range="$1..HEAD"; mode=incremental; else range=HEAD; mode=full; fi`,
		// gitleaks reads a .gitleaksignore at its source path whatever --gitleaks-ignore-path says, so its
		// source is the git directory, where the repository cannot put one.
		`g="$(git rev-parse --absolute-git-dir)" || exit 1`,
		`r="$HOME/gitleaks.json"; l="$HOME/gitleaks.log"; rm -f "$r"`,
		`gitleaks git --config ${GITLEAKS_CONFIG_PATH} --gitleaks-ignore-path ${GITLEAKS_IGNORE_DIR} --redact --no-banner --no-color --log-level error --exit-code 0 --timeout "$2" --max-target-megabytes ${GITLEAKS_MAX_TARGET_MB} --report-format json --report-path "$r" --log-opts "$range" "$g" 2>"$l"; s=$?`,
		// gitleaks exits 1 on its timeout, after writing what it found so far.
		`status=complete`,
		`if [ "$s" -ne 0 ]; then if [ -f "$r" ] && grep -q "context deadline exceeded" "$l"; then status=timed_out; else cat "$l" >&2; exit "$s"; fi; fi`,
		`echo "$mode $status"`,
		`jq -c --argjson max ${MAX_FINDINGS_PER_KIND} '{total: length, findings: (.[:$max] | map(del(.Secret, .Match)))}' "$r"`,
	],
	"\n",
)

/**
 * `trivy config` over the checked-out tree, fully offline: the checks are the ones the pinned
 * binary embeds (`--skip-check-update`), and no version check or telemetry is sent. Prints
 * `{total, findings, unparsed}`: the first failed checks, each with its file (`Target`) and type,
 * without the source lines (`CauseMetadata.Code`); how many failed; and the files Trivy could not
 * parse, read from its log (the JSON report does not list them). A failure prints only the log's
 * error lines, without the source they quote.
 */
export const TRIVY_SCRIPT = Arr.join(
	[
		`r="$HOME/trivy.json"; l="$HOME/trivy.log"`,
		`trivy config --config ${TRIVY_CONFIG_PATH} --ignorefile /dev/null --skip-check-update --skip-version-check --disable-telemetry --cache-dir "$HOME/.cache/trivy" --timeout "$1s" --format json --exit-code 0 --output "$r" . 2>"$l"; s=$?`,
		`if [ "$s" -ne 0 ]; then grep -E "FATAL|ERROR" "$l" | sed -e 's/cause="[^"]*"//g' | tail -n 5 >&2; exit "$s"; fi`,
		`jq -c --argjson max ${MAX_FINDINGS_PER_KIND} --rawfile log "$l" '[.Results[]? | .Target as $t | .Type as $ty | (.Misconfigurations // [])[] | select(.Status == "FAIL") | del(.CauseMetadata.Code, .References) | . + {Target: $t, Type: $ty}] as $all | {total: ($all | length), findings: $all[:$max], unparsed: ([$log | splits("\\n") | select(test("\\tERROR\\t") and test("pars"; "i")) | capture("file_path=\\"(?<p>[^\\"]*)\\"") | .p] | unique)}' "$r"`,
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
const GitleaksReport = Schema.fromJsonString(
	Schema.Struct({ total: Schema.Int, findings: Schema.Array(GitleaksFinding) }),
)

// One failed Trivy check as the script prints it: the check, with its result's file and type.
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
const TrivyFinding = Schema.Struct({
	...TrivyMisconfiguration.fields,
	Target: Schema.String,
	Type: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const TrivyReport = Schema.fromJsonString(
	Schema.Struct({
		total: Schema.Int,
		findings: Schema.Array(TrivyFinding),
		unparsed: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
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
	/** False when gitleaks ran out of time: the findings are what it read before that. */
	readonly finished: boolean
	readonly findings: ReadonlyArray<SecretResult>
	/** How many gitleaks reported, before the cap. */
	readonly total: number
}

export interface MisconfigurationReport {
	readonly findings: ReadonlyArray<MisconfigurationResult>
	readonly total: number
	/** Files Trivy could not parse: their checks did not run, so nothing in them is known fixed. */
	readonly unparsedFiles: ReadonlyArray<string>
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

/** The gitleaks script's stdout: the mode and status line, then the report. */
export const parseSecretReport = Effect.fn("RepoScan.parseSecretReport")(function* (stdout: string) {
	const newline = Option.getOrElse(Str.indexOf("\n")(stdout), () => -1)
	const [mode, status] = Str.split(" ")(Str.trim(newline < 0 ? stdout : Str.slice(0, newline)(stdout)))
	if ((mode !== "full" && mode !== "incremental") || (status !== "complete" && status !== "timed_out"))
		return yield* new RepoScanReportError({ message: "The secret scan printed no mode line" })
	const report = yield* Schema.decodeEffect(GitleaksReport)(
		Str.trim(newline < 0 ? "" : Str.slice(Num.increment(newline))(stdout)),
	).pipe(Effect.mapError(reportError("The secret scan report could not be read")))
	const findings = Arr.map(report.findings, (row): SecretResult => ({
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
		mode,
		finished: status === "complete",
		findings: findings.slice(0, MAX_FINDINGS_PER_KIND),
		total: Num.ReducerMax.combine(report.total, findings.length),
	} satisfies SecretReport
})

/** The Trivy script's stdout. Only failed checks become findings. */
export const parseMisconfigurationReport = Effect.fn("RepoScan.parseMisconfigurationReport")(function* (
	stdout: string,
) {
	const report = yield* Schema.decodeEffect(TrivyReport)(Str.trim(stdout)).pipe(
		Effect.mapError(reportError("The misconfiguration report could not be read")),
	)
	const findings = Arr.flatMap(report.findings, (check): ReadonlyArray<MisconfigurationResult> => {
		if (check.Status !== undefined && check.Status !== "FAIL") return []
		const cause = check.CauseMetadata
		return [
			{
				ruleId: check.ID,
				title: nonEmpty(check.Title) ?? nonEmpty(check.Message) ?? check.ID,
				description: nonEmpty(check.Message) ?? nonEmpty(check.Description),
				severity: trivySeverity(check.Severity),
				filePath: check.Target,
				startLine: positiveLine(cause?.StartLine),
				endLine: positiveLine(cause?.EndLine),
				resolution: nonEmpty(check.Resolution),
				resourceType: nonEmpty(check.Type ?? undefined),
				resource: nonEmpty(cause?.Resource),
				primaryUrl: nonEmpty(check.PrimaryURL),
			},
		]
	})
	return {
		findings: findings.slice(0, MAX_FINDINGS_PER_KIND),
		total: Num.ReducerMax.combine(report.total, findings.length),
		unparsedFiles: report.unparsed ?? [],
	} satisfies MisconfigurationReport
})
