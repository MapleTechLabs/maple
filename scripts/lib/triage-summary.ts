import type {
	FindErrorsOutput,
	ListAlertIncidentsOutput,
	ListErrorIssuesOutput,
	ListMapleFeedbackOutput,
	SearchConsolePagesOutput,
	SearchConsoleQueriesOutput,
} from "@maple/domain/mcp-outputs"

export const READ_ONLY_TRIAGE_TOOLS = [
	"find_errors",
	"list_error_issues",
	"list_maple_feedback",
	"list_alert_incidents",
	"search_console_pages",
	"search_console_queries",
] as const

export type TriageToolName = (typeof READ_ONLY_TRIAGE_TOOLS)[number]

const READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(READ_ONLY_TRIAGE_TOOLS)

export const isReadOnlyTriageTool = (name: string): name is TriageToolName => READ_ONLY_TOOL_SET.has(name)

export interface TriageOptions {
	readonly hours: number
	readonly feedbackDays: number
	readonly environment: string | undefined
	readonly limit: number
	readonly scMinImpressions: number
	readonly scMaxCtr: number
	readonly json: boolean
	readonly help: boolean
}

export const DEFAULT_TRIAGE_OPTIONS: TriageOptions = {
	hours: 24,
	feedbackDays: 7,
	environment: "production",
	limit: 5,
	scMinImpressions: 100,
	scMaxCtr: 0.03,
	json: false,
	help: false,
}

export type ParseArgsResult =
	| { readonly ok: true; readonly options: TriageOptions }
	| { readonly ok: false; readonly error: string }

export const USAGE_TEXT = [
	"Usage: bun run scripts/triage-summary.ts [options]",
	"",
	"Read-only morning triage digest using Maple CLI local auth (keychain/config/env).",
	"Works from any git worktree without copying .mcp.json.",
	"",
	"Options:",
	"  --hours <n>               Lookback hours for errors and noisy alerts (default: 24, max: 168)",
	"  --feedback-days <n>       Lookback days for customer feedback (default: 7, max: 90)",
	"  --env <name|all>          Deployment environment filter for errors (default: production)",
	"  --limit <n>               Max items per section (default: 5, max: 20)",
	"  --sc-min-impressions <n>  Min Search Console impressions for outliers (default: 100)",
	"  --sc-max-ctr <pct>        Max Search Console CTR % for outliers (default: 3)",
	"  --json                    Emit sanitized JSON instead of text digest",
	"  -h, --help                Show this help",
].join("\n")

const parseBoundedInt = (raw: string, flag: string, min: number, max: number): number | string => {
	if (!/^\d+$/.test(raw)) return `${flag} must be an integer between ${min} and ${max}`
	const parsed = Number.parseInt(raw, 10)
	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
		return `${flag} must be an integer between ${min} and ${max}`
	}
	return parsed
}

const parseBoundedPercent = (raw: string, flag: string): number | string => {
	const parsed = Number(raw)
	if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
		return `${flag} must be a percentage greater than 0 and at most 100`
	}
	return parsed / 100
}

export const parseTriageArgs = (argv: ReadonlyArray<string>): ParseArgsResult => {
	let hours = DEFAULT_TRIAGE_OPTIONS.hours
	let feedbackDays = DEFAULT_TRIAGE_OPTIONS.feedbackDays
	let environment = DEFAULT_TRIAGE_OPTIONS.environment
	let limit = DEFAULT_TRIAGE_OPTIONS.limit
	let scMinImpressions = DEFAULT_TRIAGE_OPTIONS.scMinImpressions
	let scMaxCtr = DEFAULT_TRIAGE_OPTIONS.scMaxCtr
	let json = false
	let help = false

	const takeValue = (
		flag: string,
		inline: string | undefined,
		index: number,
	): [string, number] | string => {
		if (inline !== undefined) return [inline, index]
		const next = argv[index + 1]
		if (next === undefined || next.startsWith("-")) {
			return `Missing value for ${flag}`
		}
		return [next, index + 1]
	}

	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i]
		if (token === undefined) continue
		if (token === "-h" || token === "--help") {
			help = true
			continue
		}
		if (token === "--json") {
			json = true
			continue
		}
		const eqIndex = token.indexOf("=")
		const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token
		const inline = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined

		switch (flag) {
			case "--hours": {
				const taken = takeValue(flag, inline, i)
				if (typeof taken === "string") return { ok: false, error: taken }
				const parsed = parseBoundedInt(taken[0], flag, 1, 168)
				if (typeof parsed === "string") return { ok: false, error: parsed }
				hours = parsed
				i = taken[1]
				break
			}
			case "--feedback-days": {
				const taken = takeValue(flag, inline, i)
				if (typeof taken === "string") return { ok: false, error: taken }
				const parsed = parseBoundedInt(taken[0], flag, 1, 90)
				if (typeof parsed === "string") return { ok: false, error: parsed }
				feedbackDays = parsed
				i = taken[1]
				break
			}
			case "--env": {
				const taken = takeValue(flag, inline, i)
				if (typeof taken === "string") return { ok: false, error: taken }
				const trimmed = taken[0].trim()
				if (trimmed.length === 0) return { ok: false, error: "--env must not be empty" }
				environment = trimmed.toLowerCase() === "all" ? undefined : trimmed
				i = taken[1]
				break
			}
			case "--limit": {
				const taken = takeValue(flag, inline, i)
				if (typeof taken === "string") return { ok: false, error: taken }
				const parsed = parseBoundedInt(taken[0], flag, 1, 20)
				if (typeof parsed === "string") return { ok: false, error: parsed }
				limit = parsed
				i = taken[1]
				break
			}
			case "--sc-min-impressions": {
				const taken = takeValue(flag, inline, i)
				if (typeof taken === "string") return { ok: false, error: taken }
				const parsed = parseBoundedInt(taken[0], flag, 1, 10_000_000)
				if (typeof parsed === "string") return { ok: false, error: parsed }
				scMinImpressions = parsed
				i = taken[1]
				break
			}
			case "--sc-max-ctr": {
				const taken = takeValue(flag, inline, i)
				if (typeof taken === "string") return { ok: false, error: taken }
				const parsed = parseBoundedPercent(taken[0], flag)
				if (typeof parsed === "string") return { ok: false, error: parsed }
				scMaxCtr = parsed
				i = taken[1]
				break
			}
			default:
				return { ok: false, error: `Unknown argument: ${token}` }
		}
	}

	return {
		ok: true,
		options: {
			hours,
			feedbackDays,
			environment,
			limit,
			scMinImpressions,
			scMaxCtr,
			json,
			help,
		},
	}
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Collapse control characters and whitespace so untrusted text stays on one line. */
export const singleLine = (value: string): string => {
	let out = ""
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i)
		out += code <= 0x1f || code === 0x7f ? " " : (value[i] ?? "")
	}
	return out.replace(/\s+/g, " ").trim()
}

const firstNonZero = (...comparisons: ReadonlyArray<number>): number => {
	for (const value of comparisons) {
		if (value !== 0) return value
	}
	return 0
}

export const truncate = (value: string, max: number): string => {
	const clean = singleLine(value)
	if (clean.length <= max) return clean
	if (max <= 1) return "…"
	return `${clean.slice(0, max - 1).trimEnd()}…`
}

/**
 * Redact secrets, tokens, auth headers, and URLs while preserving newlines.
 * Used as a final defense-in-depth pass before writing output.
 */
export const redactSensitiveText = (text: string, sensitiveValues: ReadonlyArray<string> = []): string => {
	let cleaned = text
		.replace(
			/(["'])(authorization|proxy-authorization|x-api-key|cookie|set-cookie)\1\s*[:=]\s*(["'])(?:\\.|(?!\3)[^\\\r\n])*\3/gi,
			"$1$2$1: $3[redacted-header]$3",
		)
		.replace(
			/\b(authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*[:=][^\r\n]+/gi,
			"$1: [redacted-header]",
		)
		.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [redacted-token]")
		.replace(/\bmaple_[a-z]{2,12}_[A-Za-z0-9_-]{6,}\b/gi, "[redacted-token]")
		.replace(/https?:\/\/[^\s'"),;\\]+/gi, "[redacted-url]")

	const orderedSecrets = [...sensitiveValues]
		.map((s) => s.trim())
		.filter((s) => s.length >= 4)
		.sort((a, b) => b.length - a.length)

	for (const secret of orderedSecrets) {
		cleaned = cleaned.replace(new RegExp(escapeRegex(secret), "gi"), "[redacted]")
	}
	return cleaned
}

/**
 * Scrub secrets, tokens, auth headers, and URLs from any diagnostic or untrusted text
 * and collapse it to a single line before printing.
 */
export const sanitizeDiagnostics = (text: string, sensitiveValues: ReadonlyArray<string> = []): string =>
	redactSensitiveText(singleLine(text), sensitiveValues)

export type ErrorTrend = "new" | "spike" | "up" | "down" | "steady" | "unknown"

export interface ErrorGroupDigestItem {
	readonly fingerprintHash: string
	readonly label: string
	readonly sampleMessage: string
	readonly count: number
	readonly previousCount: number | undefined
	readonly delta: number | undefined
	readonly pctChange: number | undefined
	readonly trend: ErrorTrend
	readonly affectedServicesCount: number
	readonly serviceName: string | undefined
	readonly workflowState: string | undefined
	readonly severity: string | undefined
	readonly regressionCount: number
	readonly hasOpenIncident: boolean
	readonly lastSeen: string
}

export interface ErrorIssueMetadata {
	readonly fingerprintHash: string
	readonly fingerprintHashes?: ReadonlyArray<string> | undefined
	readonly serviceName: string
	readonly workflowState: string
	readonly severity: string | null
	readonly regressionCount: number
	readonly hasOpenIncident: boolean
}

export interface ErrorsSectionSummary {
	readonly hours: number
	readonly environment: string | undefined
	readonly totalOccurrences: number
	readonly totalGroups: number
	readonly currentTotalsPartial: boolean
	readonly previousTotalOccurrences: number | undefined
	readonly previousTotalsPartial: boolean
	readonly previousBaselineTruncated: boolean
	readonly totalPctChange: number | undefined
	readonly topGroups: ReadonlyArray<ErrorGroupDigestItem>
	readonly extraSpikes: ReadonlyArray<ErrorGroupDigestItem>
}

export interface FeedbackDigestItem {
	readonly id: string
	readonly createdAt: string
	readonly kind: string
	readonly impact: string | null
	readonly relatedTo: string | null
	readonly orgId: string
	readonly agent: string
	readonly summary: string
}

export interface FeedbackSectionSummary {
	readonly days: number
	readonly total: number
	readonly truncated: boolean
	readonly blockingCount: number
	readonly degradedCount: number
	readonly bugCount: number
	readonly items: ReadonlyArray<FeedbackDigestItem>
}

export interface FiringAlertItem {
	readonly id: string
	readonly ruleName: string
	readonly severity: string
	readonly group: string
	readonly signalType: string
	readonly comparator: string
	readonly threshold: number
	readonly lastObservedValue: number | null
	readonly acknowledgedBy: string | null
	readonly holdReason: string | null
	readonly firstTriggeredAt: string
}

export interface NoisyAlertRuleItem {
	readonly ruleId: string
	readonly ruleName: string
	readonly severity: string
	readonly totalFirings: number
	readonly openCount: number
	readonly resolvedCount: number
}

export interface AlertsSectionSummary {
	readonly hours: number
	readonly totalFiring: number
	readonly unackedFiring: number
	readonly firingTruncated: boolean
	readonly noisyTruncated: boolean
	readonly recentlyResolvedCount: number | undefined
	readonly firing: ReadonlyArray<FiringAlertItem>
	readonly noisy: ReadonlyArray<NoisyAlertRuleItem>
}

export interface SearchConsolePageOutlier {
	readonly path: string
	readonly host: string
	readonly impressions: number
	readonly clicks: number
	readonly ctr: number
	readonly position: number
	readonly sessions: number
	readonly bounceRate: number | null
}

export interface SearchConsoleQueryOutlier {
	readonly query: string
	readonly impressions: number
	readonly clicks: number
	readonly ctr: number
	readonly position: number
}

export interface SearchConsoleSectionSummary {
	readonly dataThrough: string | null
	readonly minImpressions: number
	readonly maxCtr: number
	readonly pagesScanned: number
	readonly queriesScanned: number
	readonly pagesTruncated: boolean
	readonly queriesTruncated: boolean
	readonly totals:
		| {
				readonly clicks: number
				readonly impressions: number
				readonly ctr: number
				readonly position: number
		  }
		| undefined
	readonly pageOutliers: ReadonlyArray<SearchConsolePageOutlier>
	readonly queryOutliers: ReadonlyArray<SearchConsoleQueryOutlier>
	readonly warning: string | undefined
}

export type SectionResult<T> =
	| { readonly status: "ok"; readonly data: T }
	| { readonly status: "unavailable"; readonly reason: string }

export interface TriageDigest {
	readonly generatedAt: string
	readonly hours: number
	readonly feedbackDays: number
	readonly environment: string | undefined
	readonly errors: SectionResult<ErrorsSectionSummary>
	readonly feedback: SectionResult<FeedbackSectionSummary>
	readonly alerts: SectionResult<AlertsSectionSummary>
	readonly searchConsole: SectionResult<SearchConsoleSectionSummary>
}

const classifyTrend = (
	count: number,
	previousCount: number | undefined,
): {
	readonly trend: ErrorTrend
	readonly delta: number | undefined
	readonly pctChange: number | undefined
} => {
	if (previousCount === undefined) {
		return { trend: "unknown", delta: undefined, pctChange: undefined }
	}
	const delta = count - previousCount
	if (previousCount === 0) {
		return { trend: "new", delta, pctChange: undefined }
	}
	const pctChange = (delta / previousCount) * 100
	if (count >= previousCount * 2 && delta >= 5) {
		return { trend: "spike", delta, pctChange }
	}
	if (pctChange >= 25 && delta >= 3) {
		return { trend: "up", delta, pctChange }
	}
	if (pctChange <= -25) {
		return { trend: "down", delta, pctChange }
	}
	return { trend: "steady", delta, pctChange }
}

export const summarizeErrors = (input: {
	readonly current: typeof FindErrorsOutput.Type
	readonly currentLimit?: number | undefined
	readonly previous?: typeof FindErrorsOutput.Type | undefined
	readonly previousLimit?: number | undefined
	readonly issues?: typeof ListErrorIssuesOutput.Type | undefined
	readonly extraIssueMetadata?: ReadonlyArray<ErrorIssueMetadata> | undefined
	readonly hours: number
	readonly environment: string | undefined
	readonly limit: number
}): ErrorsSectionSummary => {
	const prevCounts = new Map<string, number>()
	if (input.previous !== undefined) {
		for (const row of input.previous.errors) {
			prevCounts.set(row.fingerprintHash, row.count)
		}
	}

	const previousBaselineTruncated =
		input.previous !== undefined &&
		(input.previous.totals !== undefined
			? input.previous.errors.length < input.previous.totals.fingerprints
			: input.previousLimit !== undefined && input.previous.errors.length >= input.previousLimit)

	const issuesByFingerprint = new Map<
		string,
		{
			readonly serviceName: string
			readonly workflowState: string
			readonly severity: string | null
			readonly regressionCount: number
			readonly hasOpenIncident: boolean
		}
	>()

	const indexIssueMetadata = (meta: ErrorIssueMetadata): void => {
		const hashes =
			meta.fingerprintHashes !== undefined && meta.fingerprintHashes.length > 0
				? [meta.fingerprintHash, ...meta.fingerprintHashes]
				: [meta.fingerprintHash]
		for (const hash of hashes) {
			if (!issuesByFingerprint.has(hash)) {
				issuesByFingerprint.set(hash, {
					serviceName: meta.serviceName,
					workflowState: meta.workflowState,
					severity: meta.severity,
					regressionCount: meta.regressionCount,
					hasOpenIncident: meta.hasOpenIncident,
				})
			}
		}
	}

	if (input.extraIssueMetadata !== undefined) {
		for (const meta of input.extraIssueMetadata) {
			indexIssueMetadata(meta)
		}
	}
	if (input.issues !== undefined) {
		for (const issue of input.issues.issues) {
			indexIssueMetadata(issue)
		}
	}

	const enriched: Array<ErrorGroupDigestItem> = input.current.errors.map((row) => {
		const matchedPrev = prevCounts.get(row.fingerprintHash)
		const previousCount =
			input.previous === undefined
				? undefined
				: matchedPrev !== undefined
					? matchedPrev
					: previousBaselineTruncated
						? undefined
						: 0
		const { trend, delta, pctChange } = classifyTrend(row.count, previousCount)
		const issue = issuesByFingerprint.get(row.fingerprintHash)
		return {
			fingerprintHash: row.fingerprintHash,
			label: singleLine(row.label),
			sampleMessage: singleLine(row.sampleMessage),
			count: row.count,
			previousCount,
			delta,
			pctChange,
			trend,
			affectedServicesCount: row.affectedServicesCount,
			serviceName: issue?.serviceName,
			workflowState: issue?.workflowState,
			severity: issue?.severity ?? undefined,
			regressionCount: issue?.regressionCount ?? 0,
			hasOpenIncident: issue?.hasOpenIncident ?? false,
			lastSeen: row.lastSeen,
		}
	})

	enriched.sort((a, b) => firstNonZero(b.count - a.count, b.lastSeen.localeCompare(a.lastSeen)))
	const topGroups = enriched.slice(0, input.limit)
	const shownHashes = new Set(topGroups.map((g) => g.fingerprintHash))

	const extraSpikes = enriched
		.filter(
			(item) =>
				!shownHashes.has(item.fingerprintHash) &&
				(item.trend === "spike" || (item.trend === "new" && item.count >= 10)),
		)
		.sort((a, b) => firstNonZero((b.delta ?? b.count) - (a.delta ?? a.count), b.count - a.count))
		.slice(0, 2)

	const currentTotalsPartial =
		input.current.totals === undefined &&
		input.currentLimit !== undefined &&
		input.current.errors.length >= input.currentLimit
	const previousTotalsPartial =
		input.previous !== undefined &&
		input.previous.totals === undefined &&
		input.previousLimit !== undefined &&
		input.previous.errors.length >= input.previousLimit

	const totalOccurrences =
		input.current.totals?.occurrences ?? input.current.errors.reduce((sum, row) => sum + row.count, 0)
	const totalGroups = input.current.totals?.fingerprints ?? input.current.errors.length
	const previousTotalOccurrences =
		input.previous === undefined
			? undefined
			: (input.previous.totals?.occurrences ??
				input.previous.errors.reduce((sum, row) => sum + row.count, 0))
	const totalPctChange =
		!currentTotalsPartial &&
		!previousTotalsPartial &&
		previousTotalOccurrences !== undefined &&
		previousTotalOccurrences > 0
			? ((totalOccurrences - previousTotalOccurrences) / previousTotalOccurrences) * 100
			: undefined

	return {
		hours: input.hours,
		environment: input.environment,
		totalOccurrences,
		totalGroups,
		currentTotalsPartial,
		previousTotalOccurrences,
		previousTotalsPartial,
		previousBaselineTruncated,
		totalPctChange,
		topGroups,
		extraSpikes,
	}
}

export const summarizeFeedback = (input: {
	readonly output: typeof ListMapleFeedbackOutput.Type
	readonly days: number
	readonly limit: number
}): FeedbackSectionSummary => {
	const sorted = [...input.output.reports].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
	const blockingCount = sorted.filter((r) => r.impact === "blocking").length
	const degradedCount = sorted.filter((r) => r.impact === "degraded").length
	const bugCount = sorted.filter((r) => r.kind === "bug").length
	const truncated = sorted.length >= input.output.limit

	const items: Array<FeedbackDigestItem> = sorted.slice(0, input.limit).map((report) => {
		const agent = [report.agentName, report.agentModel].filter(Boolean).join("/") || report.agentType
		return {
			id: report.id,
			createdAt: report.createdAt,
			kind: report.kind,
			impact: report.impact,
			relatedTo: report.relatedTo,
			orgId: report.orgId,
			agent: singleLine(agent),
			summary: singleLine(report.summary),
		}
	})

	return {
		days: input.days,
		total: sorted.length,
		truncated,
		blockingCount,
		degradedCount,
		bugCount,
		items,
	}
}

const severityRank = (severity: string): number => {
	switch (severity.toLowerCase()) {
		case "critical":
			return 0
		case "high":
			return 1
		case "warning":
			return 2
		case "medium":
			return 3
		case "info":
			return 4
		case "low":
			return 5
		default:
			return 10
	}
}

const parseTimestampMs = (raw: string | null | undefined): number | undefined => {
	if (!raw) return undefined
	const normalized = raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`
	const parsed = Date.parse(normalized)
	return Number.isNaN(parsed) ? undefined : parsed
}

export const summarizeAlerts = (input: {
	readonly open: typeof ListAlertIncidentsOutput.Type
	readonly extraOpen?: ReadonlyArray<typeof ListAlertIncidentsOutput.Type> | undefined
	readonly resolved?: typeof ListAlertIncidentsOutput.Type | undefined
	readonly nowMs: number
	readonly hours: number
	readonly limit: number
}): AlertsSectionSummary => {
	const cutoffMs = input.nowMs - input.hours * 3_600_000

	const openById = new Map<string, (typeof input.open.incidents)[number]>()
	for (const batch of [input.open, ...(input.extraOpen ?? [])]) {
		for (const incident of batch.incidents) {
			if (incident.status === "open" && !openById.has(incident.id)) {
				openById.set(incident.id, incident)
			}
		}
	}
	const openIncidents = [...openById.values()]
	const sortedOpen = [...openIncidents].sort((a, b) => {
		const ackDiff = Number(a.acknowledgedAt != null) - Number(b.acknowledgedAt != null)
		if (ackDiff !== 0) return ackDiff
		const sevDiff = severityRank(a.severity) - severityRank(b.severity)
		if (sevDiff !== 0) return sevDiff
		return b.firstTriggeredAt.localeCompare(a.firstTriggeredAt)
	})

	const firing: Array<FiringAlertItem> = sortedOpen.slice(0, input.limit).map((i) => ({
		id: i.id,
		ruleName: singleLine(i.ruleName),
		severity: i.severity,
		group: singleLine(i.groupLabel ?? i.groupKey ?? "all"),
		signalType: i.signalType,
		comparator: i.comparator,
		threshold: i.threshold,
		lastObservedValue: i.lastObservedValue,
		acknowledgedBy: i.acknowledgedBy ?? null,
		holdReason: i.holdReason,
		firstTriggeredAt: i.firstTriggeredAt,
	}))

	const unackedFiring = openIncidents.filter((i) => i.acknowledgedAt == null).length

	const triggeredInWindow = (incident: (typeof input.open.incidents)[number]): boolean => {
		const triggeredMs = parseTimestampMs(incident.firstTriggeredAt)
		return triggeredMs !== undefined && triggeredMs >= cutoffMs
	}

	const resolvedInWindowCount = (input.resolved?.incidents ?? []).filter((i) => {
		const resolvedMs = parseTimestampMs(i.resolvedAt ?? i.firstTriggeredAt)
		return resolvedMs !== undefined && resolvedMs >= cutoffMs
	}).length

	const byRule = new Map<
		string,
		{
			readonly ruleId: string
			readonly ruleName: string
			severity: string
			openCount: number
			resolvedCount: number
		}
	>()

	const recordIncident = (
		incident: (typeof input.open.incidents)[number],
		kind: "open" | "resolved",
	): void => {
		const existing = byRule.get(incident.ruleId)
		if (existing === undefined) {
			byRule.set(incident.ruleId, {
				ruleId: incident.ruleId,
				ruleName: singleLine(incident.ruleName),
				severity: incident.severity,
				openCount: kind === "open" ? 1 : 0,
				resolvedCount: kind === "resolved" ? 1 : 0,
			})
			return
		}
		if (severityRank(incident.severity) < severityRank(existing.severity)) {
			existing.severity = incident.severity
		}
		if (kind === "open") existing.openCount += 1
		else existing.resolvedCount += 1
	}

	const seenIds = new Set<string>()
	for (const incident of openIncidents) {
		if (!triggeredInWindow(incident)) continue
		seenIds.add(incident.id)
		recordIncident(incident, "open")
	}
	for (const incident of input.resolved?.incidents ?? []) {
		if (seenIds.has(incident.id)) continue
		if (!triggeredInWindow(incident)) continue
		seenIds.add(incident.id)
		recordIncident(incident, "resolved")
	}

	const noisy: Array<NoisyAlertRuleItem> = [...byRule.values()]
		.map((entry) => ({
			ruleId: entry.ruleId,
			ruleName: entry.ruleName,
			severity: entry.severity,
			totalFirings: entry.openCount + entry.resolvedCount,
			openCount: entry.openCount,
			resolvedCount: entry.resolvedCount,
		}))
		.filter((entry) => entry.totalFirings >= 2)
		.sort((a, b) =>
			firstNonZero(
				b.totalFirings - a.totalFirings,
				severityRank(a.severity) - severityRank(b.severity),
				a.ruleName.localeCompare(b.ruleName),
			),
		)
		.slice(0, input.limit)

	const firingTruncated =
		input.open.hasMore === true || (input.extraOpen ?? []).some((batch) => batch.hasMore === true)
	const noisyTruncated = firingTruncated || input.resolved === undefined || input.resolved.hasMore === true
	const recentlyResolvedCount =
		input.hours === 24 && input.open.recentlyResolvedCount !== undefined
			? input.open.recentlyResolvedCount
			: input.resolved !== undefined
				? resolvedInWindowCount
				: undefined

	return {
		hours: input.hours,
		totalFiring: openIncidents.length,
		unackedFiring,
		firingTruncated,
		noisyTruncated,
		recentlyResolvedCount,
		firing,
		noisy,
	}
}

export const summarizeSearchConsole = (input: {
	readonly pages?: typeof SearchConsolePagesOutput.Type | undefined
	readonly queries?: typeof SearchConsoleQueriesOutput.Type | undefined
	readonly minImpressions: number
	readonly maxCtr: number
	readonly limit: number
	readonly sensitiveValues?: ReadonlyArray<string> | undefined
}): SearchConsoleSectionSummary => {
	const pageCap = input.queries !== undefined ? Math.min(input.limit, 4) : input.limit
	const queryCap = input.pages !== undefined ? Math.min(input.limit, 3) : input.limit

	const pageOutliers: Array<SearchConsolePageOutlier> = (input.pages?.pages ?? [])
		.filter((row) => row.impressions >= input.minImpressions && row.ctr <= input.maxCtr)
		.sort((a, b) => firstNonZero(b.impressions - a.impressions, a.ctr - b.ctr, a.position - b.position))
		.slice(0, pageCap)
		.map((row) => ({
			path: singleLine(row.path || "/"),
			host: singleLine(row.host),
			impressions: row.impressions,
			clicks: row.clicks,
			ctr: row.ctr,
			position: row.position,
			sessions: row.sessions,
			bounceRate: row.bounceRate,
		}))

	const queryOutliers: Array<SearchConsoleQueryOutlier> = (input.queries?.queries ?? [])
		.filter((row) => row.impressions >= input.minImpressions && row.ctr <= input.maxCtr)
		.sort((a, b) => firstNonZero(b.impressions - a.impressions, a.ctr - b.ctr, a.position - b.position))
		.slice(0, queryCap)
		.map((row) => ({
			query: singleLine(row.query),
			impressions: row.impressions,
			clicks: row.clicks,
			ctr: row.ctr,
			position: row.position,
		}))

	const rawError = input.pages?.site.lastError ?? input.queries?.site.lastError ?? null
	const warning =
		rawError === null
			? undefined
			: `Last Search Console sync error: ${sanitizeDiagnostics(rawError, input.sensitiveValues)}`

	return {
		dataThrough: input.pages?.site.dataThrough ?? input.queries?.site.dataThrough ?? null,
		minImpressions: input.minImpressions,
		maxCtr: input.maxCtr,
		pagesScanned: input.pages?.pages.length ?? 0,
		queriesScanned: input.queries?.queries.length ?? 0,
		pagesTruncated: input.pages?.truncated === true,
		queriesTruncated: input.queries?.truncated === true,
		totals: input.queries
			? {
					clicks: input.queries.totals.clicks,
					impressions: input.queries.totals.impressions,
					ctr: input.queries.totals.ctr,
					position: input.queries.totals.position,
				}
			: undefined,
		pageOutliers,
		queryOutliers,
		warning,
	}
}

/**
 * Redact all string fields inside a `TriageDigest` before JSON serialization so
 * `--json` never corrupts JSON string escaping while guaranteeing zero secret/URL leaks.
 */
export const redactDigest = (
	digest: TriageDigest,
	sensitiveValues: ReadonlyArray<string> = [],
): TriageDigest => {
	const clean = (value: string): string => redactSensitiveText(value, sensitiveValues)
	const cleanOptional = (value: string | undefined): string | undefined =>
		value === undefined ? undefined : clean(value)
	const cleanNullable = (value: string | null): string | null => (value === null ? null : clean(value))

	const cleanErrorItem = (item: ErrorGroupDigestItem): ErrorGroupDigestItem => ({
		...item,
		fingerprintHash: clean(item.fingerprintHash),
		label: clean(item.label),
		sampleMessage: clean(item.sampleMessage),
		serviceName: cleanOptional(item.serviceName),
		workflowState: cleanOptional(item.workflowState),
		severity: cleanOptional(item.severity),
		lastSeen: clean(item.lastSeen),
	})

	return {
		...digest,
		generatedAt: clean(digest.generatedAt),
		environment: cleanOptional(digest.environment),
		errors:
			digest.errors.status === "unavailable"
				? { status: "unavailable", reason: clean(digest.errors.reason) }
				: {
						status: "ok",
						data: {
							...digest.errors.data,
							environment: cleanOptional(digest.errors.data.environment),
							topGroups: digest.errors.data.topGroups.map(cleanErrorItem),
							extraSpikes: digest.errors.data.extraSpikes.map(cleanErrorItem),
						},
					},
		feedback:
			digest.feedback.status === "unavailable"
				? { status: "unavailable", reason: clean(digest.feedback.reason) }
				: {
						status: "ok",
						data: {
							...digest.feedback.data,
							items: digest.feedback.data.items.map((item) => ({
								...item,
								id: clean(item.id),
								createdAt: clean(item.createdAt),
								kind: clean(item.kind),
								impact: cleanNullable(item.impact),
								relatedTo: cleanNullable(item.relatedTo),
								orgId: clean(item.orgId),
								agent: clean(item.agent),
								summary: clean(item.summary),
							})),
						},
					},
		alerts:
			digest.alerts.status === "unavailable"
				? { status: "unavailable", reason: clean(digest.alerts.reason) }
				: {
						status: "ok",
						data: {
							...digest.alerts.data,
							firing: digest.alerts.data.firing.map((item) => ({
								...item,
								id: clean(item.id),
								ruleName: clean(item.ruleName),
								severity: clean(item.severity),
								group: clean(item.group),
								signalType: clean(item.signalType),
								comparator: clean(item.comparator),
								acknowledgedBy: cleanNullable(item.acknowledgedBy),
								holdReason: cleanNullable(item.holdReason),
								firstTriggeredAt: clean(item.firstTriggeredAt),
							})),
							noisy: digest.alerts.data.noisy.map((item) => ({
								...item,
								ruleId: clean(item.ruleId),
								ruleName: clean(item.ruleName),
								severity: clean(item.severity),
							})),
						},
					},
		searchConsole:
			digest.searchConsole.status === "unavailable"
				? { status: "unavailable", reason: clean(digest.searchConsole.reason) }
				: {
						status: "ok",
						data: {
							...digest.searchConsole.data,
							dataThrough: cleanNullable(digest.searchConsole.data.dataThrough),
							warning: cleanOptional(digest.searchConsole.data.warning),
							pageOutliers: digest.searchConsole.data.pageOutliers.map((row) => ({
								...row,
								path: clean(row.path),
								host: clean(row.host),
							})),
							queryOutliers: digest.searchConsole.data.queryOutliers.map((row) => ({
								...row,
								query: clean(row.query),
							})),
						},
					},
	}
}

const formatCount = (n: number): string => {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
	if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`
	return n.toLocaleString("en-US")
}

const formatPct = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`

const formatSignedPct = (pct: number): string => {
	const rounded = Math.round(pct)
	return rounded >= 0 ? `+${rounded}%` : `${rounded}%`
}

const formatShortTimestamp = (iso: string): string => {
	const clean = singleLine(iso).replace("T", " ")
	return clean.length >= 16 ? clean.slice(0, 16) : clean
}

const formatComparator = (comparator: string): string => {
	switch (comparator) {
		case "gt":
			return ">"
		case "gte":
			return ">="
		case "lt":
			return "<"
		case "lte":
			return "<="
		case "eq":
			return "="
		case "neq":
			return "!="
		default:
			return comparator
	}
}

const formatErrorTrendBadge = (item: ErrorGroupDigestItem): string => {
	if (item.trend === "new") return "NEW"
	if (item.trend === "spike" && item.pctChange !== undefined) {
		return `${formatSignedPct(item.pctChange)} SPIKE`
	}
	if (item.pctChange !== undefined) return formatSignedPct(item.pctChange)
	return "—"
}

const formatErrorLine = (item: ErrorGroupDigestItem): string => {
	const badge = formatErrorTrendBadge(item)
	const scope =
		item.serviceName ?? `${item.affectedServicesCount} svc${item.affectedServicesCount === 1 ? "" : "s"}`
	const message =
		item.sampleMessage.length > 0 && item.sampleMessage !== item.label
			? ` — ${truncate(item.sampleMessage, 54)}`
			: ""
	const tags: Array<string> = [`fp:${item.fingerprintHash.slice(0, 8)}`]
	if (item.hasOpenIncident) tags.push("open incident")
	if (item.regressionCount > 0) tags.push(`regressed ${item.regressionCount}x`)
	return `  - ${formatCount(item.count)} (${badge}) · ${truncate(scope, 24)} · ${truncate(item.label, 38)}${message} [${tags.join(" · ")}]`
}

export const formatTriageDigest = (digest: TriageDigest): string => {
	const lines: Array<string> = []
	const envLabel = digest.environment ?? "all"
	lines.push(
		`Maple Morning Triage · ${formatShortTimestamp(digest.generatedAt)} UTC · window ${digest.hours}h · env ${envLabel}`,
	)
	lines.push("")

	// 1. Errors
	if (digest.errors.status === "unavailable") {
		lines.push(`1. ERRORS (${digest.hours}h) — Unavailable: ${digest.errors.reason}`)
	} else {
		const e = digest.errors.data
		const occLabel = `${formatCount(e.totalOccurrences)}${e.currentTotalsPartial ? "+" : ""}`
		const groupLabel = `${formatCount(e.totalGroups)}${e.currentTotalsPartial ? "+" : ""}`
		const prevPart =
			e.previousTotalOccurrences !== undefined
				? ` · prev ${e.hours}h: ${formatCount(e.previousTotalOccurrences)}${e.previousTotalsPartial ? "+" : ""}${
						e.totalPctChange !== undefined ? ` (${formatSignedPct(e.totalPctChange)})` : ""
					}`
				: ""
		lines.push(`1. ERRORS (${e.hours}h · ${occLabel} occ / ${groupLabel} groups${prevPart})`)
		if (e.topGroups.length === 0) {
			lines.push("  - None in window.")
		} else {
			for (const item of e.topGroups) {
				lines.push(formatErrorLine(item))
			}
			if (e.extraSpikes.length > 0) {
				lines.push("  Spikes outside top volume:")
				for (const spike of e.extraSpikes) {
					lines.push(formatErrorLine(spike))
				}
			}
		}
	}
	lines.push("")

	// 2. Customer feedback
	if (digest.feedback.status === "unavailable") {
		lines.push(`2. CUSTOMER FEEDBACK (${digest.feedbackDays}d) — Unavailable: ${digest.feedback.reason}`)
	} else {
		const f = digest.feedback.data
		const highlights: Array<string> = []
		if (f.blockingCount > 0) highlights.push(`${f.blockingCount} blocking`)
		if (f.degradedCount > 0) highlights.push(`${f.degradedCount} degraded`)
		if (f.bugCount > 0) highlights.push(`${f.bugCount} bug${f.bugCount === 1 ? "" : "s"}`)
		const suffix = highlights.length > 0 ? ` · ${highlights.join(", ")}` : ""
		const countLabel = f.truncated
			? `newest ${f.total}+ reports`
			: `${f.total} report${f.total === 1 ? "" : "s"}`
		lines.push(`2. CUSTOMER FEEDBACK (${f.days}d · ${countLabel}${suffix})`)
		if (f.items.length === 0) {
			lines.push("  - No open feedback items in window.")
		} else {
			for (const item of f.items) {
				const tag = item.impact ? `${item.kind}/${item.impact}` : item.kind
				const related = item.relatedTo ? ` ${truncate(item.relatedTo, 24)}` : ""
				lines.push(
					`  - ${formatShortTimestamp(item.createdAt)} · [${tag}]${related} — ${truncate(item.summary, 64)} (${item.id} · ${truncate(item.agent, 20)})`,
				)
			}
		}
	}
	lines.push("")

	// 3. Alerts
	if (digest.alerts.status === "unavailable") {
		lines.push(`3. ALERTS (${digest.hours}h) — Unavailable: ${digest.alerts.reason}`)
	} else {
		const a = digest.alerts.data
		const firingCountLabel = a.firingTruncated ? `${a.totalFiring}+` : `${a.totalFiring}`
		const unackedNote =
			a.totalFiring > 0 ? ` (${a.unackedFiring}${a.firingTruncated ? "+" : ""} unack)` : ""
		const noisySuffix = a.noisyTruncated ? " (partial)" : ""
		const resolvedPart =
			a.recentlyResolvedCount !== undefined
				? `${a.recentlyResolvedCount} resolved`
				: "resolved unavailable"
		lines.push(
			`3. ALERTS (${firingCountLabel} firing${unackedNote} · ${a.noisy.length} noisy in ${a.hours}h${noisySuffix} · ${resolvedPart})`,
		)
		if (a.firing.length === 0 && a.noisy.length === 0) {
			lines.push("  - All quiet.")
		} else {
			if (a.firing.length > 0) {
				lines.push("  Firing:")
				for (const item of a.firing) {
					const val = item.lastObservedValue !== null ? String(item.lastObservedValue) : "-"
					const state = item.holdReason
						? `hold:${truncate(item.holdReason, 20)}`
						: item.acknowledgedBy
							? `ack:${truncate(item.acknowledgedBy, 16)}`
							: "unack"
					lines.push(
						`  - [${item.severity}] ${truncate(item.ruleName, 32)} · ${truncate(item.group, 24)} · ${val} ${formatComparator(item.comparator)} ${item.threshold} · ${state} · since ${formatShortTimestamp(item.firstTriggeredAt)}`,
					)
				}
			}
			if (a.noisy.length > 0) {
				lines.push(`  Noisy (${a.hours}h):`)
				for (const item of a.noisy) {
					lines.push(
						`  - [${item.severity}] ${truncate(item.ruleName, 36)} — ${item.totalFirings}x (${item.openCount} open, ${item.resolvedCount} resolved)`,
					)
				}
			}
		}
	}
	lines.push("")

	// 4. Search Console
	if (digest.searchConsole.status === "unavailable") {
		lines.push(`4. SEARCH CONSOLE OUTLIERS — Unavailable: ${digest.searchConsole.reason}`)
	} else {
		const sc = digest.searchConsole.data
		const throughPart = sc.dataThrough ? `through ${sc.dataThrough}` : "28d"
		const totalsPart =
			sc.totals !== undefined
				? ` · ${formatCount(sc.totals.clicks)} clicks / ${formatCount(sc.totals.impressions)} impr · CTR ${formatPct(sc.totals.ctr)}`
				: ""
		const rulePart = `<= ${formatPct(sc.maxCtr)} CTR, >= ${formatCount(sc.minImpressions)} impr`
		const truncated = sc.pagesTruncated || sc.queriesTruncated
		const truncatedNote = truncated ? " · top rows truncated" : ""
		lines.push(`4. SEARCH CONSOLE OUTLIERS (${throughPart}${totalsPart} · ${rulePart}${truncatedNote})`)
		if (sc.warning !== undefined) {
			lines.push(`  Note: ${truncate(sc.warning, 90)}`)
		}
		if (sc.pageOutliers.length === 0 && sc.queryOutliers.length === 0) {
			lines.push(
				truncated
					? `  - No outliers matched in scanned top ${sc.pagesScanned} pages / ${sc.queriesScanned} queries (results truncated).`
					: "  - No high-impression / low-CTR outliers matched thresholds.",
			)
		} else {
			if (sc.pageOutliers.length > 0) {
				lines.push("  Pages:")
				for (const row of sc.pageOutliers) {
					lines.push(
						`  - ${truncate(row.path, 48)} · ${formatCount(row.impressions)} impr · ${formatPct(row.ctr)} CTR · pos ${row.position.toFixed(1)} · ${formatCount(row.clicks)} clicks`,
					)
				}
			}
			if (sc.queryOutliers.length > 0) {
				lines.push("  Queries:")
				for (const row of sc.queryOutliers) {
					lines.push(
						`  - "${truncate(row.query, 44)}" · ${formatCount(row.impressions)} impr · ${formatPct(row.ctr)} CTR · pos ${row.position.toFixed(1)} · ${formatCount(row.clicks)} clicks`,
					)
				}
			}
		}
	}

	return lines.join("\n")
}
