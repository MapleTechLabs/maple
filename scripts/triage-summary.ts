#!/usr/bin/env bun
/**
 * Read-only morning triage CLI digest that works from any git worktree without `.mcp.json`.
 *
 * Reuses the Maple CLI's local credential resolution (`MAPLE_API_TOKEN`/`MAPLE_API_KEY`,
 * `~/.maple/config.json`, and the OS keychain via `apps/cli/src/core/credential-store.ts`)
 * and stateless MCP JSON-RPC client (`apps/cli/src/core/mcp-client.ts`).
 *
 * Strictly read-only: only calls allowlisted read-only MCP tools and never writes config,
 * never mutates remote state, and never prints tokens, headers, or MCP URLs.
 */
import * as os from "node:os"
import * as path from "node:path"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import {
	Config,
	DateTime,
	Duration,
	Effect,
	Layer,
	Logger,
	Number as Num,
	Option,
	Redacted,
	Result,
	Schema,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import {
	readConfigFile,
	resolveEnvToken,
	storedTokenFor,
	type StoredConfig,
} from "../apps/cli/src/core/config"
import { credentialAccount, readNativeCredential } from "../apps/cli/src/core/credential-store"
import {
	makeMcpClient,
	type MapleMcpClient,
	type McpArg,
	type McpToolOutput,
} from "../apps/cli/src/core/mcp-client"
import {
	formatTriageDigest,
	isReadOnlyTriageTool,
	parseTriageArgs,
	redactDigest,
	redactSensitiveText,
	sanitizeDiagnostics,
	summarizeAlerts,
	summarizeErrors,
	summarizeFeedback,
	summarizeSearchConsole,
	USAGE_TEXT,
	type ErrorIssueMetadata,
	type SectionResult,
	type TriageDigest,
	type TriageOptions,
	type TriageToolName,
} from "./lib/triage-summary"

const DEFAULT_API_URL = "https://api.maple.dev"
const CONFIG_PATH = path.join(os.homedir(), ".maple", "config.json")
const TOOL_TIMEOUT = Duration.seconds(30)

const optionalEnv = (key: string) => Config.String(key).pipe(Config.option, Config.map(Option.getOrUndefined))

const triageEnvConfig = Config.all({
	MAPLE_API_URL: optionalEnv("MAPLE_API_URL"),
	MAPLE_API_TOKEN: Config.Redacted("MAPLE_API_TOKEN").pipe(
		Config.option,
		Config.map(Option.getOrUndefined),
	),
	MAPLE_API_KEY: Config.Redacted("MAPLE_API_KEY").pipe(Config.option, Config.map(Option.getOrUndefined)),
})

interface ResolvedCredentials {
	readonly apiUrl: string
	readonly token: Redacted.Redacted
	readonly sensitiveValues: ReadonlyArray<string>
}

class TriageToolError extends Schema.TaggedError<TriageToolError>()("@maple/scripts/TriageToolError", {
	tool: Schema.String,
	message: Schema.String,
	unauthorized: Schema.Boolean,
}) {}

const collectSensitiveValues = (apiUrl: string, rawToken: string): ReadonlyArray<string> => {
	const trimmedUrl = apiUrl.replace(/\/$/, "")
	const origin = Result.try(() => credentialAccount(apiUrl))
	const values = [rawToken, apiUrl, trimmedUrl, `${trimmedUrl}/mcp`]
	if (Result.isSuccess(origin)) {
		values.push(origin.success, `${origin.success}/mcp`)
	}
	return [...new Set(values.filter((v) => v.trim().length > 0))]
}

/**
 * Strictly read-only credential resolution mirroring `apps/cli/src/core/config.ts`:
 *   1. `MAPLE_API_TOKEN` / `MAPLE_API_KEY` env vars
 *   2. `~/.maple/config.json` file-stored token (origin-checked)
 *   3. OS keychain (`maple-cli` / origin) via `readNativeCredential`
 */
const resolveReadOnlyCredentials = Effect.gen(function* () {
	const fs = yield* FileSystem
	const stored = yield* readConfigFile(fs, CONFIG_PATH).pipe(
		Effect.catchTag("@maple/cli/ConfigFileError", () => Effect.succeed<StoredConfig>({})),
	)
	const env = yield* triageEnvConfig
	const apiUrl = env.MAPLE_API_URL?.trim() || stored.apiUrl?.trim() || DEFAULT_API_URL
	const envToken = resolveEnvToken(env.MAPLE_API_TOKEN, env.MAPLE_API_KEY)
	const fileToken = storedTokenFor(stored, apiUrl)
	const nativeToken =
		!envToken &&
		!fileToken &&
		(stored.credentialStore === "keychain" || stored.credentialStore === undefined)
			? yield* readNativeCredential(apiUrl)
			: undefined
	const rawToken = envToken ?? fileToken ?? nativeToken
	if (!rawToken) return undefined
	return {
		apiUrl,
		token: Redacted.make(rawToken),
		sensitiveValues: collectSensitiveValues(apiUrl, rawToken),
	} satisfies ResolvedCredentials
})

const isUnauthorizedError = (error: unknown): boolean => {
	if (typeof error !== "object" || error === null) return false
	if ("_tag" in error && error._tag === "@maple/cli/RemoteToolUnauthorized") return true
	if ("cause" in error) return isUnauthorizedError(error.cause)
	return false
}

const errorMessageOf = (error: unknown): string => {
	if (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof error.message === "string"
	) {
		return error.message
	}
	return String(error)
}

const makeReadOnlyCaller = (
	mcp: MapleMcpClient,
	sensitiveValues: ReadonlyArray<string>,
): (<K extends TriageToolName>(
	tool: K,
	args: Record<string, McpArg>,
) => Effect.Effect<McpToolOutput<K>, TriageToolError>) => {
	return <K extends TriageToolName>(tool: K, args: Record<string, McpArg>) => {
		if (!isReadOnlyTriageTool(tool)) {
			return Effect.fail(
				new TriageToolError({
					tool,
					message: "blocked non-read-only tool call",
					unauthorized: false,
				}),
			)
		}
		return mcp.call(tool, args).pipe(
			Effect.timeout(TOOL_TIMEOUT),
			Effect.mapError((error) => {
				const unauthorized = isUnauthorizedError(error)
				const rawMessage =
					typeof error === "object" &&
					error !== null &&
					"_tag" in error &&
					error._tag === "TimeoutError"
						? `${tool} timed out`
						: errorMessageOf(error)
				return new TriageToolError({
					tool,
					message: unauthorized
						? "workspace refused credentials (401/403)"
						: sanitizeDiagnostics(rawMessage, sensitiveValues),
					unauthorized,
				})
			}),
		)
	}
}

interface SectionOutcome<T> {
	readonly result: SectionResult<T>
	readonly unauthorized: boolean
}

const toSectionOutcome = <T, R>(
	effect: Effect.Effect<T, TriageToolError, R>,
): Effect.Effect<SectionOutcome<T>, never, R> =>
	effect.pipe(
		Effect.map((data): SectionOutcome<T> => ({ result: { status: "ok", data }, unauthorized: false })),
		Effect.catchTag("@maple/scripts/TriageToolError", (error) =>
			Effect.succeed<SectionOutcome<T>>({
				result: { status: "unavailable", reason: error.message },
				unauthorized: error.unauthorized,
			}),
		),
	)

const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const V2IssueAliasRow = Schema.Struct({
	fingerprint_hash: Schema.String,
	fingerprint_hashes: Schema.optionalKey(Schema.Array(Schema.String)),
	service_name: Schema.String,
	workflow_state: Schema.String,
	severity: Schema.NullOr(Schema.String),
	regression_count: Schema.Number,
	has_open_incident: Schema.Boolean,
})

const V2IssueListResponse = Schema.Struct({
	data: Schema.Array(V2IssueAliasRow),
})

const decodeV2IssueList = Schema.decodeUnknownEffect(Schema.fromJsonString(V2IssueListResponse))

/**
 * Resolve merged/re-keyed alias fingerprints to their owning error issues via the read-only
 * `GET /v2/error_issues?fingerprint_hash=…` endpoint (`ownsAnyHash`). Best-effort: returns
 * an empty array if the v2 route is unavailable or returns non-2xx.
 */
const fetchIssueMetadataByFingerprints = (
	credentials: ResolvedCredentials,
	fingerprints: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<ErrorIssueMetadata>, never, HttpClient.HttpClient> => {
	if (fingerprints.length === 0) return Effect.succeed([])
	return Effect.gen(function* () {
		const http = yield* HttpClient.HttpClient
		const base = credentials.apiUrl.replace(/\/$/, "")
		const params = new URLSearchParams({
			fingerprint_hash: fingerprints.join(","),
			limit: "50",
		})
		const request = HttpClientRequest.get(`${base}/v2/error_issues?${params.toString()}`).pipe(
			HttpClientRequest.bearerToken(Redacted.value(credentials.token)),
			HttpClientRequest.setHeader("accept", "application/json"),
		)
		const response = yield* http.execute(request).pipe(Effect.timeout(TOOL_TIMEOUT))
		if (response.status < 200 || response.status >= 300) return []
		const text = yield* response.text
		const decoded = yield* decodeV2IssueList(text)
		return decoded.data.map((row): ErrorIssueMetadata => ({
			fingerprintHash: row.fingerprint_hash,
			fingerprintHashes: row.fingerprint_hashes,
			serviceName: row.service_name,
			workflowState: row.workflow_state,
			severity: row.severity,
			regressionCount: row.regression_count,
			hasOpenIncident: row.has_open_incident,
		}))
	}).pipe(Effect.orElseSucceed(() => []))
}

const MAX_TOOL_LIMIT = 200

const fetchDigest = (
	options: TriageOptions,
	credentials: ResolvedCredentials,
): Effect.Effect<
	{ readonly digest: TriageDigest; readonly allUnauthorized: boolean; readonly allUnavailable: boolean },
	never,
	HttpClient.HttpClient
> =>
	Effect.gen(function* () {
		const now = yield* DateTime.now
		const nowMs = DateTime.toEpochMillis(now)

		const currentEnd = DateTime.formatIso(now)
		const currentStart = DateTime.formatIso(DateTime.subtract(now, { hours: options.hours }))
		const previousStart = DateTime.formatIso(
			DateTime.subtract(now, { hours: Num.multiply(options.hours, 2) }),
		)
		const feedbackStart = DateTime.formatIso(DateTime.subtract(now, { days: options.feedbackDays }))

		const mcp = yield* makeMcpClient(credentials.apiUrl, Redacted.value(credentials.token))
		const callTool = makeReadOnlyCaller(mcp, credentials.sensitiveValues)

		const errorsSection = toSectionOutcome(
			Effect.gen(function* () {
				const errorLimit = Num.ReducerMax.combine(Num.multiply(options.limit, 4), 25)
				const [current, previous, issues] = yield* Effect.all(
					[
						callTool("find_errors", {
							start_time: currentStart,
							end_time: currentEnd,
							environment: options.environment,
							limit: errorLimit,
						}),
						callTool("find_errors", {
							start_time: previousStart,
							end_time: currentStart,
							environment: options.environment,
							limit: MAX_TOOL_LIMIT,
						}).pipe(Effect.orElseSucceed(() => undefined)),
						callTool("list_error_issues", {
							kind: "error",
							last_seen_after: currentStart,
							compact: true,
							limit: 50,
						}).pipe(Effect.orElseSucceed(() => undefined)),
					],
					{ concurrency: "unbounded" },
				)
				const knownCanonical = new Set((issues?.issues ?? []).map((issue) => issue.fingerprintHash))
				const unmatchedFingerprints = current.errors
					.map((row) => row.fingerprintHash)
					.filter((hash) => !knownCanonical.has(hash))
					.slice(0, 25)
				const extraIssueMetadata = yield* fetchIssueMetadataByFingerprints(
					credentials,
					unmatchedFingerprints,
				)
				return summarizeErrors({
					current,
					previous,
					previousLimit: MAX_TOOL_LIMIT,
					issues,
					extraIssueMetadata,
					hours: options.hours,
					environment: options.environment,
					limit: options.limit,
				})
			}),
		)

		const feedbackSection = toSectionOutcome(
			callTool("list_maple_feedback", {
				start_time: feedbackStart,
				limit: MAX_TOOL_LIMIT,
			}).pipe(
				Effect.map((output) =>
					summarizeFeedback({
						output,
						days: options.feedbackDays,
						limit: options.limit,
					}),
				),
			),
		)

		const alertsSection = toSectionOutcome(
			Effect.gen(function* () {
				const [open, resolved] = yield* Effect.all(
					[
						callTool("list_alert_incidents", { status: "open", limit: MAX_TOOL_LIMIT }),
						callTool("list_alert_incidents", { status: "resolved", limit: MAX_TOOL_LIMIT }).pipe(
							Effect.orElseSucceed(() => undefined),
						),
					],
					{ concurrency: "unbounded" },
				)
				const extraOpen =
					open.hasMore === true
						? (yield* Effect.all(
								[
									callTool("list_alert_incidents", {
										status: "open",
										severity: "critical",
										limit: MAX_TOOL_LIMIT,
									}).pipe(Effect.orElseSucceed(() => undefined)),
									callTool("list_alert_incidents", {
										status: "open",
										acknowledged: false,
										limit: MAX_TOOL_LIMIT,
									}).pipe(Effect.orElseSucceed(() => undefined)),
								],
								{ concurrency: "unbounded" },
							)).filter((batch): batch is NonNullable<typeof batch> => batch !== undefined)
						: undefined
				return summarizeAlerts({
					open,
					extraOpen,
					resolved,
					nowMs,
					hours: options.hours,
					limit: options.limit,
				})
			}),
		)

		const searchConsoleSection: Effect.Effect<SectionOutcome<ReturnType<typeof summarizeSearchConsole>>> =
			Effect.gen(function* () {
				const [pagesResult, queriesResult] = yield* Effect.all(
					[
						Effect.result(
							callTool("search_console_pages", { sort: "impressions", limit: MAX_TOOL_LIMIT }),
						),
						Effect.result(
							callTool("search_console_queries", {
								sort: "impressions",
								limit: MAX_TOOL_LIMIT,
							}),
						),
					],
					{ concurrency: "unbounded" },
				)
				const pages = Result.isSuccess(pagesResult) ? pagesResult.success : undefined
				const queries = Result.isSuccess(queriesResult) ? queriesResult.success : undefined
				if (pages === undefined && queries === undefined) {
					const pagesErr = Result.isFailure(pagesResult) ? pagesResult.failure : undefined
					const queriesErr = Result.isFailure(queriesResult) ? queriesResult.failure : undefined
					const unauthorized = Boolean(pagesErr?.unauthorized && queriesErr?.unauthorized)
					const reason = pagesErr?.message ?? queriesErr?.message ?? "Search Console not available"
					return {
						result: { status: "unavailable" as const, reason },
						unauthorized,
					}
				}
				return {
					result: {
						status: "ok" as const,
						data: summarizeSearchConsole({
							pages,
							queries,
							minImpressions: options.scMinImpressions,
							maxCtr: options.scMaxCtr,
							limit: options.limit,
							sensitiveValues: credentials.sensitiveValues,
						}),
					},
					unauthorized: false,
				}
			})

		const [errors, feedback, alerts, searchConsole] = yield* Effect.all(
			[errorsSection, feedbackSection, alertsSection, searchConsoleSection],
			{ concurrency: "unbounded" },
		)

		const outcomes = [errors, feedback, alerts, searchConsole]
		const allUnauthorized = outcomes.every((o) => o.unauthorized)
		const allUnavailable = outcomes.every((o) => o.result.status === "unavailable")

		const digest: TriageDigest = {
			generatedAt: currentEnd,
			hours: options.hours,
			feedbackDays: options.feedbackDays,
			environment: options.environment,
			errors: errors.result,
			feedback: feedback.result,
			alerts: alerts.result,
			searchConsole: searchConsole.result,
		}

		return { digest, allUnauthorized, allUnavailable }
	})

const main = Effect.gen(function* () {
	const parsed = parseTriageArgs(process.argv.slice(2))
	if (!parsed.ok) {
		process.stderr.write(`Error: ${parsed.error}\n\n${USAGE_TEXT}\n`)
		process.exitCode = 2
		return
	}
	if (parsed.options.help) {
		process.stdout.write(`${USAGE_TEXT}\n`)
		return
	}

	const credentials = yield* resolveReadOnlyCredentials
	if (credentials === undefined) {
		process.stderr.write(
			"Error: No Maple CLI credentials found in MAPLE_API_TOKEN/MAPLE_API_KEY, ~/.maple/config.json, or OS keychain.\n" +
				"Run `maple auth login` or set MAPLE_API_TOKEN to authenticate.\n",
		)
		process.exitCode = 1
		return
	}

	const { digest, allUnauthorized, allUnavailable } = yield* fetchDigest(parsed.options, credentials)
	if (allUnauthorized) {
		process.stderr.write(
			"Error: Authentication failed (workspace refused credentials). Run `maple auth login` to refresh.\n",
		)
		process.exitCode = 1
		return
	}

	const safeDigest = redactDigest(digest, credentials.sensitiveValues)
	const safeOutput = parsed.options.json
		? encodePrettyJson(safeDigest)
		: redactSensitiveText(formatTriageDigest(safeDigest), credentials.sensitiveValues)
	process.stdout.write(`${safeOutput}\n`)

	if (allUnavailable) {
		process.exitCode = 1
	}
})

const MainLayer = Layer.mergeAll(
	NodeServices.layer,
	FetchHttpClient.layer,
	Layer.succeed(Logger.LogToStderr, true),
)

main.pipe(Effect.provide(MainLayer), NodeRuntime.runMain)
