import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { arrayField, isRecord, numberField, recordField, stringField } from "./json-shape"
import {
	DEFAULT_TRIAGE_OPTIONS,
	formatTriageDigest,
	isReadOnlyTriageTool,
	parseTriageArgs,
	READ_ONLY_TRIAGE_TOOLS,
	redactSensitiveText,
	sanitizeDiagnostics,
	summarizeAlerts,
	summarizeErrors,
	summarizeFeedback,
	summarizeSearchConsole,
	type TriageDigest,
} from "./triage-summary"

describe("parseTriageArgs", () => {
	test("returns defaults when called with no arguments", () => {
		expect(parseTriageArgs([])).toEqual({ ok: true, options: DEFAULT_TRIAGE_OPTIONS })
	})

	test("parses space-separated and equals-separated flags", () => {
		const parsed = parseTriageArgs([
			"--hours",
			"48",
			"--feedback-days=14",
			"--env",
			"staging",
			"--limit=3",
			"--sc-min-impressions",
			"250",
			"--sc-max-ctr=2.5",
			"--json",
		])
		expect(parsed).toEqual({
			ok: true,
			options: {
				hours: 48,
				feedbackDays: 14,
				environment: "staging",
				limit: 3,
				scMinImpressions: 250,
				scMaxCtr: 0.025,
				json: true,
				help: false,
			},
		})
	})

	test("treats --env all as unfiltered", () => {
		const parsed = parseTriageArgs(["--env", "all"])
		expect(parsed.ok).toBe(true)
		if (parsed.ok) {
			expect(parsed.options.environment).toBeUndefined()
		}
	})

	test("recognizes -h and --help", () => {
		const shortHelp = parseTriageArgs(["-h"])
		const longHelp = parseTriageArgs(["--help"])
		expect(shortHelp.ok && shortHelp.options.help).toBe(true)
		expect(longHelp.ok && longHelp.options.help).toBe(true)
	})

	test("rejects invalid and unknown arguments", () => {
		expect(parseTriageArgs(["--hours"]).ok).toBe(false)
		expect(parseTriageArgs(["--hours", "0"]).ok).toBe(false)
		expect(parseTriageArgs(["--hours", "999"]).ok).toBe(false)
		expect(parseTriageArgs(["--limit", "abc"]).ok).toBe(false)
		expect(parseTriageArgs(["--sc-max-ctr", "0"]).ok).toBe(false)
		expect(parseTriageArgs(["--sc-max-ctr", "150"]).ok).toBe(false)
		expect(parseTriageArgs(["--env", "   "]).ok).toBe(false)
		expect(parseTriageArgs(["--bogus"]).ok).toBe(false)
	})
})

describe("isReadOnlyTriageTool", () => {
	test("allows only the declared read-only triage tools", () => {
		for (const tool of READ_ONLY_TRIAGE_TOOLS) {
			expect(isReadOnlyTriageTool(tool)).toBe(true)
		}
		expect(isReadOnlyTriageTool("transition_error_issue")).toBe(false)
		expect(isReadOnlyTriageTool("delete_alert_rule")).toBe(false)
		expect(isReadOnlyTriageTool("send_maple_feedback")).toBe(false)
		expect(isReadOnlyTriageTool("acknowledge_alert_incident")).toBe(false)
		expect(isReadOnlyTriageTool("run_sql")).toBe(false)
	})
})

describe("sanitization and redaction", () => {
	test("scrubs tokens, headers, MCP URLs, and explicit sensitive values", () => {
		const secretToken = "maple_ak_secret1234567890"
		const mcpUrl = "https://api.maple.dev/mcp"
		const raw =
			`could not reach ${mcpUrl}\nAuthorization: Bearer ${secretToken} ` +
			`x-api-key=abc1234567890 failed with maple_sk_anotherSecret99`

		const sanitized = sanitizeDiagnostics(raw, [secretToken, "https://api.maple.dev", mcpUrl])
		expect(sanitized).not.toContain(secretToken)
		expect(sanitized).not.toContain("maple_sk_anotherSecret99")
		expect(sanitized).not.toContain("api.maple.dev")
		expect(sanitized).not.toContain("/mcp")
		expect(sanitized).not.toContain("abc1234567890")
		expect(sanitized).not.toContain("\n")
	})

	test("redactSensitiveText masks multi-word auth schemes, cookies, and quoted JSON auth headers", () => {
		const input =
			'Authorization: Basic dXNlcjpwYXNz\nCookie: session=abcd1234; csrf=efgh5678\n{"Authorization":"Basic c2VjcmV0OnBhc3M=","x-api-key":"mySecretKey99","ok":"yes"}\nSafe line'
		const redacted = redactSensitiveText(input)
		expect(redacted).not.toContain("dXNlcjpwYXNz")
		expect(redacted).not.toContain("abcd1234")
		expect(redacted).not.toContain("efgh5678")
		expect(redacted).not.toContain("c2VjcmV0OnBhc3M=")
		expect(redacted).not.toContain("mySecretKey99")
		expect(redacted).toContain('"ok":"yes"')
		expect(redacted).toContain("Safe line")
	})

	test("redactSensitiveText preserves multi-line layout while redacting secrets and URLs", () => {
		const input =
			"Line 1: https://api.maple.dev/mcp\nLine 2: Bearer eyJhbGciOiJIUzI1NiJ9.payload\nLine 3: ok"
		const redacted = redactSensitiveText(input, ["https://api.maple.dev"])
		expect(redacted.split("\n")).toHaveLength(3)
		expect(redacted).not.toContain("api.maple.dev")
		expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9")
		expect(redacted).toContain("Line 3: ok")
	})
})

describe("summarizeErrors", () => {
	const timeRange = { start: "2026-12-20T00:00:00Z", end: "2026-12-21T00:00:00Z" }

	test("computes spikes, new groups, issue metadata, and extra spikes outside top limit", () => {
		const summary = summarizeErrors({
			hours: 24,
			environment: "production",
			limit: 2,
			current: {
				timeRange,
				identity: "all",
				totals: { occurrences: 650, fingerprints: 4, noExceptionCount: 10 },
				errors: [
					{
						fingerprintHash: "111111110001",
						label: "SteadyError",
						sampleMessage: "same old error",
						count: 300,
						affectedServicesCount: 1,
						lastSeen: "2026-12-21T00:50:00Z",
					},
					{
						fingerprintHash: "222222220002",
						label: "UpstreamTimeout",
						sampleMessage: "gateway timed out\nstack",
						count: 200,
						affectedServicesCount: 2,
						lastSeen: "2026-12-21T00:55:00Z",
					},
					{
						fingerprintHash: "333333330003",
						label: "FreshSpikeError",
						sampleMessage: "spike outside top 2",
						count: 90,
						affectedServicesCount: 1,
						lastSeen: "2026-12-21T00:40:00Z",
					},
					{
						fingerprintHash: "444444440004",
						label: "BrandNewBurst",
						sampleMessage: "never seen yesterday",
						count: 60,
						affectedServicesCount: 1,
						lastSeen: "2026-12-21T00:30:00Z",
					},
				],
			},
			previous: {
				timeRange,
				identity: "all",
				totals: { occurrences: 400, fingerprints: 3, noExceptionCount: 0 },
				errors: [
					{
						fingerprintHash: "111111110001",
						label: "SteadyError",
						sampleMessage: "same old error",
						count: 310,
						affectedServicesCount: 1,
						lastSeen: "2026-12-20T00:50:00Z",
					},
					{
						fingerprintHash: "222222220002",
						label: "UpstreamTimeout",
						sampleMessage: "gateway timed out",
						count: 50,
						affectedServicesCount: 1,
						lastSeen: "2026-12-20T00:55:00Z",
					},
					{
						fingerprintHash: "333333330003",
						label: "FreshSpikeError",
						sampleMessage: "spike outside top 2",
						count: 15,
						affectedServicesCount: 1,
						lastSeen: "2026-12-20T00:40:00Z",
					},
				],
			},
			issues: {
				compact: true,
				total: 1,
				filters: { includeArchived: false, limit: 50 },
				issues: [
					{
						id: "iss-1",
						kind: "error",
						fingerprintHash: "222222220002",
						workflowState: "triage",
						severity: "high",
						serviceName: "maple-api",
						errorLabel: "UpstreamTimeout",
						occurrenceCount: 200,
						firstSeenAt: "2026-12-19T00:00:00Z",
						lastSeenAt: "2026-12-21T00:55:00Z",
						regressionCount: 2,
						lastResolvedAt: "2026-12-18T00:00:00Z",
						hasOpenIncident: true,
					},
				],
			},
		})

		expect(summary.totalOccurrences).toBe(650)
		expect(summary.previousTotalOccurrences).toBe(400)
		expect(Math.round(summary.totalPctChange ?? 0)).toBe(63)
		expect(summary.topGroups).toHaveLength(2)
		expect(summary.topGroups[0]?.trend).toBe("steady")
		expect(summary.topGroups[1]?.trend).toBe("spike")
		expect(summary.topGroups[1]?.serviceName).toBe("maple-api")
		expect(summary.topGroups[1]?.regressionCount).toBe(2)
		expect(summary.topGroups[1]?.hasOpenIncident).toBe(true)
		expect(summary.topGroups[1]?.sampleMessage).toBe("gateway timed out stack")
		expect(summary.extraSpikes.map((s) => s.label)).toEqual(["FreshSpikeError", "BrandNewBurst"])
		expect(summary.extraSpikes[0]?.trend).toBe("spike")
		expect(summary.extraSpikes[1]?.trend).toBe("new")
	})

	test("handles missing baseline gracefully", () => {
		const summary = summarizeErrors({
			hours: 24,
			environment: undefined,
			limit: 5,
			current: {
				timeRange,
				identity: "all",
				errors: [
					{
						fingerprintHash: "99990000",
						label: "OnlyError",
						sampleMessage: "boom",
						count: 12,
						affectedServicesCount: 1,
						lastSeen: "2026-12-21T00:55:00Z",
					},
				],
			},
		})

		expect(summary.previousTotalOccurrences).toBeUndefined()
		expect(summary.topGroups[0]?.trend).toBe("unknown")
		expect(summary.extraSpikes).toEqual([])
	})
})

describe("summarizeFeedback", () => {
	test("sorts newest first, tallies severity/kind, and collapses multiline text", () => {
		const summary = summarizeFeedback({
			days: 7,
			limit: 2,
			output: {
				limit: 20,
				filters: {},
				reports: [
					{
						id: "afb_older",
						orgId: "org_1",
						userId: "user_1",
						kind: "feature_request",
						impact: "degraded",
						summary: "Add filter\nfor tags",
						reason: "needed",
						details: null,
						relatedTo: "list_alert_rules",
						agentType: "coding_agent",
						agentName: "cursor",
						agentModel: null,
						agentVersion: null,
						source: "mcp",
						createdAt: "2026-12-19T10:00:00Z",
					},
					{
						id: "afb_newest",
						orgId: "org_2",
						userId: "user_2",
						kind: "bug",
						impact: "blocking",
						summary: "Query fails on empty group",
						reason: "500",
						details: null,
						relatedTo: "query_data",
						agentType: "coding_agent",
						agentName: "claude-code",
						agentModel: "sonnet",
						agentVersion: null,
						source: "mcp",
						createdAt: "2026-12-20T22:15:00Z",
					},
					{
						id: "afb_oldest",
						orgId: "org_3",
						userId: "user_3",
						kind: "bug",
						impact: "minor",
						summary: "Small typo",
						reason: "docs",
						details: null,
						relatedTo: null,
						agentType: "ci",
						agentName: null,
						agentModel: null,
						agentVersion: null,
						source: "api",
						createdAt: "2026-12-18T08:00:00Z",
					},
				],
			},
		})

		expect(summary.total).toBe(3)
		expect(summary.blockingCount).toBe(1)
		expect(summary.degradedCount).toBe(1)
		expect(summary.bugCount).toBe(2)
		expect(summary.items).toHaveLength(2)
		expect(summary.items[0]?.id).toBe("afb_newest")
		expect(summary.items[0]?.agent).toBe("claude-code/sonnet")
		expect(summary.items[1]?.id).toBe("afb_older")
		expect(summary.items[1]?.summary).toBe("Add filter for tags")
	})
})

describe("summarizeAlerts", () => {
	const nowMs = Date.parse("2026-12-21T01:00:00Z")

	const makeIncident = (
		overrides: Partial<{
			id: string
			ruleId: string
			ruleName: string
			severity: string
			status: string
			acknowledgedAt: string | null
			acknowledgedBy: string | null
			firstTriggeredAt: string
			resolvedAt: string | null
			groupLabel: string | null
		}>,
	) => ({
		id: overrides.id ?? "inc_1",
		ruleId: overrides.ruleId ?? "rule_1",
		ruleName: overrides.ruleName ?? "API 5xx",
		groupKey: "api",
		signalType: "traces",
		severity: overrides.severity ?? "warning",
		status: overrides.status ?? "open",
		holdReason: null,
		heldSince: null,
		acknowledgedAt: overrides.acknowledgedAt ?? null,
		acknowledgedBy: overrides.acknowledgedBy ?? null,
		threshold: 1,
		comparator: "gt",
		firstTriggeredAt: overrides.firstTriggeredAt ?? "2026-12-20T22:00:00Z",
		resolvedAt: overrides.resolvedAt ?? null,
		lastObservedValue: 3.5,
		groupLabel: overrides.groupLabel ?? "api (production)",
	})

	test("prioritizes unacknowledged critical alerts and flags noisy rules inside window", () => {
		const summary = summarizeAlerts({
			nowMs,
			hours: 24,
			limit: 5,
			open: {
				total: 2,
				openCount: 2,
				resolvedCount: 0,
				recentlyResolvedCount: 4,
				incidents: [
					makeIncident({
						id: "inc_ack_crit",
						ruleId: "rule_a",
						ruleName: "Acked Critical",
						severity: "critical",
						acknowledgedAt: "2026-12-21T00:10:00Z",
						acknowledgedBy: "alice",
					}),
					makeIncident({
						id: "inc_unack_warn",
						ruleId: "rule_flap",
						ruleName: "Flapping Rule",
						severity: "warning",
						firstTriggeredAt: "2026-12-21T00:30:00Z",
					}),
				],
			},
			resolved: {
				total: 4,
				openCount: 0,
				resolvedCount: 4,
				incidents: [
					makeIncident({
						id: "inc_flap_1",
						ruleId: "rule_flap",
						ruleName: "Flapping Rule",
						status: "resolved",
						firstTriggeredAt: "2026-12-20T12:00:00Z",
						resolvedAt: "2026-12-20T12:15:00Z",
					}),
					makeIncident({
						id: "inc_flap_2",
						ruleId: "rule_flap",
						ruleName: "Flapping Rule",
						status: "resolved",
						firstTriggeredAt: "2026-12-20T16:00:00Z",
						resolvedAt: "2026-12-20T16:15:00Z",
					}),
					// Older than 24h window: must not count as noisy in 24h
					makeIncident({
						id: "inc_old_1",
						ruleId: "rule_old",
						ruleName: "Stale Rule",
						status: "resolved",
						firstTriggeredAt: "2026-12-18T10:00:00Z",
						resolvedAt: "2026-12-18T10:20:00Z",
					}),
					makeIncident({
						id: "inc_old_2",
						ruleId: "rule_old",
						ruleName: "Stale Rule",
						status: "resolved",
						firstTriggeredAt: "2026-12-18T12:00:00Z",
						resolvedAt: "2026-12-18T12:20:00Z",
					}),
				],
			},
		})

		expect(summary.totalFiring).toBe(2)
		expect(summary.unackedFiring).toBe(1)
		expect(summary.recentlyResolvedCount).toBe(4)
		expect(summary.firing.map((f) => f.id)).toEqual(["inc_unack_warn", "inc_ack_crit"])
		expect(summary.noisy).toEqual([
			{
				ruleId: "rule_flap",
				ruleName: "Flapping Rule",
				severity: "warning",
				totalFirings: 3,
				openCount: 1,
				resolvedCount: 2,
			},
		])
	})
})

describe("summarizeSearchConsole", () => {
	const site = {
		siteUrl: "https://maple.dev/",
		dataThrough: "2026-12-18",
		historyFrom: "2026-01-01",
		lastSyncedAt: "2026-12-20T04:00:00Z",
		lastError: null,
		otherSites: [],
	}
	const timeRange = { start: "2026-11-21", end: "2026-12-18" }

	test("filters and ranks high-impression low-CTR page and query outliers", () => {
		const summary = summarizeSearchConsole({
			minImpressions: 100,
			maxCtr: 0.03,
			limit: 5,
			pages: {
				site,
				timeRange,
				sort: "impressions",
				complete: true,
				truncated: false,
				pages: [
					{
						page: "https://maple.dev/docs/healthy",
						host: "maple.dev",
						path: "/docs/healthy",
						impressions: 5000,
						clicks: 400,
						ctr: 0.08,
						position: 3.1,
						sessions: 380,
						bounceRate: 0.3,
						conversions: null,
					},
					{
						page: "https://maple.dev/docs/low-ctr-big",
						host: "maple.dev",
						path: "/docs/low-ctr-big",
						impressions: 3400,
						clicks: 34,
						ctr: 0.01,
						position: 6.4,
						sessions: 30,
						bounceRate: 0.5,
						conversions: null,
					},
					{
						page: "https://maple.dev/docs/too-small",
						host: "maple.dev",
						path: "/docs/too-small",
						impressions: 40,
						clicks: 0,
						ctr: 0,
						position: 14,
						sessions: 0,
						bounceRate: null,
						conversions: null,
					},
					{
						page: "https://maple.dev/blog/low-ctr-second",
						host: "maple.dev",
						path: "/blog/low-ctr-second",
						impressions: 1200,
						clicks: 18,
						ctr: 0.015,
						position: 9.2,
						sessions: 15,
						bounceRate: 0.4,
						conversions: null,
					},
				],
			},
			queries: {
				site,
				timeRange,
				sort: "impressions",
				comparable: true,
				truncated: false,
				totals: {
					clicks: 452,
					impressions: 12000,
					ctr: 0.0376,
					position: 7.4,
					previous: { clicks: 400, impressions: 10000, ctr: 0.04, position: 7.8 },
				},
				queries: [
					{
						query: "cloudflare workers otel",
						impressions: 1800,
						clicks: 18,
						ctr: 0.01,
						position: 5.5,
					},
					{
						query: "maple observability",
						impressions: 900,
						clicks: 250,
						ctr: 0.277,
						position: 1.2,
					},
				],
			},
		})

		expect(summary.dataThrough).toBe("2026-12-18")
		expect(summary.pageOutliers.map((p) => p.path)).toEqual(["/docs/low-ctr-big", "/blog/low-ctr-second"])
		expect(summary.queryOutliers.map((q) => q.query)).toEqual(["cloudflare workers otel"])
	})

	test("redacts URLs and tokens inside lastError warnings", () => {
		const summary = summarizeSearchConsole({
			minImpressions: 100,
			maxCtr: 0.03,
			limit: 5,
			pages: {
				site: {
					...site,
					lastError: "fetch https://api.maple.dev/mcp failed Bearer secretToken999",
				},
				timeRange,
				sort: "impressions",
				complete: true,
				truncated: false,
				pages: [],
			},
		})

		expect(summary.warning).toBeDefined()
		expect(summary.warning).not.toContain("api.maple.dev")
		expect(summary.warning).not.toContain("secretToken999")
	})
})

describe("formatTriageDigest", () => {
	test("renders a concise 1-screen 4-section digest and handles unavailable sections", () => {
		const digest: TriageDigest = {
			generatedAt: "2026-12-21T01:15:00.000Z",
			hours: 24,
			feedbackDays: 7,
			environment: "production",
			errors: {
				status: "ok",
				data: {
					hours: 24,
					environment: "production",
					totalOccurrences: 1420,
					totalGroups: 12,
					currentTotalsPartial: false,
					previousTotalOccurrences: 980,
					previousTotalsPartial: false,
					previousBaselineTruncated: false,
					totalPctChange: 44.9,
					topGroups: [
						{
							fingerprintHash: "1234567890123",
							label: "UpstreamTimeoutError",
							sampleMessage: "gateway timed out",
							count: 420,
							previousCount: 150,
							delta: 270,
							pctChange: 180,
							trend: "spike",
							affectedServicesCount: 2,
							serviceName: "maple-api",
							workflowState: "triage",
							severity: "high",
							regressionCount: 1,
							hasOpenIncident: true,
							lastSeen: "2026-12-21T01:10:00Z",
						},
					],
					extraSpikes: [],
				},
			},
			feedback: {
				status: "ok",
				data: {
					days: 7,
					total: 1,
					truncated: false,
					blockingCount: 1,
					degradedCount: 0,
					bugCount: 1,
					items: [
						{
							id: "afb_123",
							createdAt: "2026-12-20T18:42:00Z",
							kind: "bug",
							impact: "blocking",
							relatedTo: "search_traces",
							orgId: "org_abc",
							agent: "claude-code",
							summary: "Filter dropped spans",
						},
					],
				},
			},
			alerts: {
				status: "ok",
				data: {
					hours: 24,
					totalFiring: 1,
					unackedFiring: 1,
					firingTruncated: false,
					noisyTruncated: false,
					recentlyResolvedCount: 3,
					firing: [
						{
							id: "inc_1",
							ruleName: "High API 5xx Rate",
							severity: "critical",
							group: "api (production)",
							signalType: "traces",
							comparator: "gt",
							threshold: 1,
							lastObservedValue: 4.2,
							acknowledgedBy: null,
							holdReason: null,
							firstTriggeredAt: "2026-12-21T00:40:00Z",
						},
					],
					noisy: [
						{
							ruleId: "rule_2",
							ruleName: "Worker Cold Start P95",
							severity: "warning",
							totalFirings: 5,
							openCount: 0,
							resolvedCount: 5,
						},
					],
				},
			},
			searchConsole: {
				status: "unavailable",
				reason: "Search Console not connected",
			},
		}

		const rendered = formatTriageDigest(digest)
		expect(rendered).toContain(
			"Maple Morning Triage · 2026-12-21 01:15 UTC · window 24h · env production",
		)
		expect(rendered).toContain("1. ERRORS (24h · 1,420 occ / 12 groups · prev 24h: 980 (+45%))")
		expect(rendered).toContain("420 (+180% SPIKE) · maple-api · UpstreamTimeoutError")
		expect(rendered).toContain("open incident · regressed 1x")
		expect(rendered).toContain("2. CUSTOMER FEEDBACK (7d · 1 report · 1 blocking, 1 bug)")
		expect(rendered).toContain("[bug/blocking] search_traces — Filter dropped spans")
		expect(rendered).toContain("3. ALERTS (1 firing (1 unack) · 1 noisy in 24h · 3 resolved)")
		expect(rendered).toContain("[critical] High API 5xx Rate · api (production) · 4.2 > 1 · unack")
		expect(rendered).toContain("[warning] Worker Cold Start P95 — 5x (0 open, 5 resolved)")
		expect(rendered).toContain("4. SEARCH CONSOLE OUTLIERS — Unavailable: Search Console not connected")
		expect(rendered.split("\n").length).toBeLessThanOrEqual(30)
	})

	test("handles truncated baselines, merged issue aliases, old alert firings, and truncated sections", () => {
		const timeRange = { start: "2026-12-20T00:00:00Z", end: "2026-12-21T00:00:00Z" }
		const errorsSummary = summarizeErrors({
			hours: 24,
			environment: "production",
			limit: 1,
			previousLimit: 2,
			current: {
				timeRange,
				identity: "all",
				totals: { occurrences: 120, fingerprints: 2, noExceptionCount: 0 },
				errors: [
					{
						fingerprintHash: "alias_fp_2",
						label: "MergedError",
						sampleMessage: "from merged fingerprint",
						count: 80,
						affectedServicesCount: 1,
						lastSeen: "2026-12-21T00:50:00Z",
					},
					{
						fingerprintHash: "returning_fp_101",
						label: "ReturningOutsideTop100",
						sampleMessage: "existed before",
						count: 40,
						affectedServicesCount: 1,
						lastSeen: "2026-12-21T00:40:00Z",
					},
				],
			},
			previous: {
				timeRange,
				identity: "all",
				// Only 1 row returned out of 150 total fingerprints => truncated baseline
				totals: { occurrences: 900, fingerprints: 150, noExceptionCount: 0 },
				errors: [
					{
						fingerprintHash: "alias_fp_2",
						label: "MergedError",
						sampleMessage: "from merged fingerprint",
						count: 75,
						affectedServicesCount: 1,
						lastSeen: "2026-12-20T00:50:00Z",
					},
				],
			},
			extraIssueMetadata: [
				{
					fingerprintHash: "canonical_fp_1",
					fingerprintHashes: ["canonical_fp_1", "alias_fp_2"],
					serviceName: "maple-api",
					workflowState: "triage",
					severity: "high",
					regressionCount: 3,
					hasOpenIncident: true,
				},
			],
		})

		expect(errorsSummary.previousBaselineTruncated).toBe(true)
		expect(errorsSummary.topGroups[0]?.serviceName).toBe("maple-api")
		expect(errorsSummary.topGroups[0]?.regressionCount).toBe(3)
		expect(errorsSummary.topGroups[0]?.hasOpenIncident).toBe(true)
		// Unmatched group under truncated baseline must NOT be marked new or promoted to extraSpikes
		expect(errorsSummary.extraSpikes).toEqual([])

		const feedbackSummary = summarizeFeedback({
			days: 7,
			limit: 5,
			output: {
				limit: 1,
				filters: {},
				reports: [
					{
						id: "afb_cap",
						orgId: "org_1",
						userId: "user_1",
						kind: "bug",
						impact: "blocking",
						summary: "Capped report",
						reason: "cap",
						details: null,
						relatedTo: null,
						agentType: "coding_agent",
						agentName: "claude-code",
						agentModel: null,
						agentVersion: null,
						source: "mcp",
						createdAt: "2026-12-20T12:00:00Z",
					},
				],
			},
		})
		expect(feedbackSummary.truncated).toBe(true)

		const nowMs = Date.parse("2026-12-21T01:00:00Z")
		const alertsSummary = summarizeAlerts({
			nowMs,
			hours: 24,
			limit: 5,
			open: {
				total: 1,
				openCount: 1,
				resolvedCount: 0,
				hasMore: true,
				recentlyResolvedCount: 1,
				incidents: [
					{
						id: "inc_old_open",
						ruleId: "rule_old_pair",
						ruleName: "Long Running Rule",
						groupKey: "g1",
						signalType: "traces",
						severity: "warning",
						status: "open",
						holdReason: null,
						heldSince: null,
						acknowledgedAt: null,
						acknowledgedBy: null,
						threshold: 1,
						comparator: "gt",
						// Fired 3 days ago: stays in firing, must NOT count toward 24h noisy firings
						firstTriggeredAt: "2026-12-18T00:00:00Z",
						resolvedAt: null,
						lastObservedValue: 2,
					},
				],
			},
			extraOpen: [
				{
					total: 1,
					openCount: 1,
					resolvedCount: 0,
					incidents: [
						{
							id: "inc_old_crit",
							ruleId: "rule_crit",
							ruleName: "Older Critical Alert",
							groupKey: "g-crit",
							signalType: "traces",
							severity: "critical",
							status: "open",
							holdReason: null,
							heldSince: null,
							acknowledgedAt: null,
							acknowledgedBy: null,
							threshold: 1,
							comparator: "gt",
							firstTriggeredAt: "2026-12-17T00:00:00Z",
							resolvedAt: null,
							lastObservedValue: 9,
						},
					],
				},
			],
			resolved: {
				total: 1,
				openCount: 0,
				resolvedCount: 1,
				incidents: [
					{
						id: "inc_old_resolved_today",
						ruleId: "rule_old_pair",
						ruleName: "Long Running Rule",
						groupKey: "g2",
						signalType: "traces",
						severity: "warning",
						status: "resolved",
						holdReason: null,
						heldSince: null,
						acknowledgedAt: null,
						acknowledgedBy: null,
						threshold: 1,
						comparator: "gt",
						// Fired 3 days ago, resolved today: must NOT count as a firing in last 24h
						firstTriggeredAt: "2026-12-18T01:00:00Z",
						resolvedAt: "2026-12-21T00:30:00Z",
						lastObservedValue: 2,
					},
				],
			},
		})
		expect(alertsSummary.firingTruncated).toBe(true)
		expect(alertsSummary.firing.map((f) => f.id)).toEqual(["inc_old_crit", "inc_old_open"])
		expect(alertsSummary.noisy).toEqual([])

		const scSummary = summarizeSearchConsole({
			minImpressions: 100,
			maxCtr: 0.03,
			limit: 5,
			pages: {
				site: {
					siteUrl: "https://maple.dev/",
					dataThrough: "2026-12-18",
					historyFrom: "2026-01-01",
					lastSyncedAt: "2026-12-20T04:00:00Z",
					lastError: null,
					otherSites: [],
				},
				timeRange: { start: "2026-11-21", end: "2026-12-18" },
				sort: "impressions",
				complete: true,
				truncated: true,
				pages: [
					{
						page: "https://maple.dev/healthy",
						host: "maple.dev",
						path: "/healthy",
						impressions: 5000,
						clicks: 500,
						ctr: 0.1,
						position: 2.0,
						sessions: 400,
						bounceRate: 0.3,
						conversions: null,
					},
				],
			},
		})
		expect(scSummary.pagesTruncated).toBe(true)

		const rendered = formatTriageDigest({
			generatedAt: "2026-12-21T01:00:00Z",
			hours: 24,
			feedbackDays: 7,
			environment: "production",
			errors: { status: "ok", data: errorsSummary },
			feedback: { status: "ok", data: feedbackSummary },
			alerts: { status: "ok", data: alertsSummary },
			searchConsole: { status: "ok", data: scSummary },
		})
		expect(rendered).toContain("newest 1+ reports")
		expect(rendered).toContain("2+ firing")
		expect(rendered).toContain("Older Critical Alert")
		expect(rendered).toContain("top rows truncated")
		expect(rendered).toContain("results truncated")
	})

	test("suppresses error pct change on partial totals and marks unavailable resolved alert history", () => {
		const timeRange = { start: "2026-12-20T00:00:00Z", end: "2026-12-21T00:00:00Z" }
		const partialErrors = summarizeErrors({
			hours: 24,
			environment: "production",
			limit: 5,
			currentLimit: 25,
			previousLimit: 2,
			current: {
				timeRange,
				identity: "all",
				totals: { occurrences: 1000, fingerprints: 250, noExceptionCount: 0 },
				errors: [
					{
						fingerprintHash: "fp_1",
						label: "ErrA",
						sampleMessage: "a",
						count: 400,
						affectedServicesCount: 1,
						lastSeen: "2026-12-21T00:50:00Z",
					},
				],
			},
			// totals omitted & row count === previousLimit => partial sum, must suppress pctChange
			previous: {
				timeRange,
				identity: "all",
				errors: [
					{
						fingerprintHash: "fp_1",
						label: "ErrA",
						sampleMessage: "a",
						count: 400,
						affectedServicesCount: 1,
						lastSeen: "2026-12-20T00:50:00Z",
					},
					{
						fingerprintHash: "fp_2",
						label: "ErrB",
						sampleMessage: "b",
						count: 400,
						affectedServicesCount: 1,
						lastSeen: "2026-12-20T00:40:00Z",
					},
				],
			},
		})
		expect(partialErrors.previousTotalsPartial).toBe(true)
		expect(partialErrors.totalPctChange).toBeUndefined()

		const alertsNoResolved = summarizeAlerts({
			nowMs: Date.parse("2026-12-21T01:00:00Z"),
			hours: 48,
			limit: 5,
			open: {
				total: 0,
				openCount: 0,
				resolvedCount: 0,
				incidents: [],
			},
			resolved: undefined,
		})
		expect(alertsNoResolved.noisyTruncated).toBe(true)
		expect(alertsNoResolved.recentlyResolvedCount).toBeUndefined()

		const rendered = formatTriageDigest({
			generatedAt: "2026-12-21T01:00:00Z",
			hours: 48,
			feedbackDays: 7,
			environment: "production",
			errors: { status: "ok", data: partialErrors },
			feedback: { status: "unavailable", reason: "forbidden" },
			alerts: { status: "ok", data: alertsNoResolved },
			searchConsole: { status: "unavailable", reason: "not connected" },
		})
		expect(rendered).toContain("prev 24h: 800+")
		expect(rendered).not.toContain("+25%")
		expect(rendered).toContain("0 noisy in 48h (partial) · resolved unavailable")
	})
})

describe("triage-summary CLI end-to-end (mock MCP server)", () => {
	const scriptPath = resolve(import.meta.dir, "../triage-summary.ts")

	const runCli = async (args: ReadonlyArray<string>, env: Record<string, string>) => {
		const proc = Bun.spawn(["bun", "run", scriptPath, ...args], {
			env: {
				PATH: process.env.PATH ?? "",
				HOME: "/nonexistent-home-for-triage-test",
				...env,
			},
			stdout: "pipe",
			stderr: "pipe",
		})
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		])
		return { exitCode, stdout, stderr }
	}

	test("renders digest over stateless /mcp and never leaks token, headers, or MCP URL", async () => {
		const calledTools: Array<string> = []
		const fakeToken = "maple_ak_testSecretToken987654"
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req): Promise<Response> {
				const url = new URL(req.url)
				if (url.pathname !== "/mcp" || req.headers.get("authorization") !== `Bearer ${fakeToken}`) {
					return new Response("unauthorized", { status: 401 })
				}
				const rawBody: unknown = await req.json()
				const id = numberField(rawBody, "id") ?? 1
				const tool = stringField(recordField(rawBody, "params"), "name") ?? ""
				calledTools.push(tool)

				const reply = (structuredContent: unknown) =>
					Response.json({
						jsonrpc: "2.0",
						id,
						result: { content: [{ type: "text", text: "ok" }], structuredContent },
					})

				switch (tool) {
					case "find_errors":
						return reply({
							timeRange: { start: "2026-12-20T00:00:00Z", end: "2026-12-21T00:00:00Z" },
							identity: "all",
							totals: { occurrences: 42, fingerprints: 1, noExceptionCount: 0 },
							errors: [
								{
									fingerprintHash: "777788889999",
									label: "DbTimeoutError",
									sampleMessage: "connection pool exhausted",
									count: 42,
									affectedServicesCount: 1,
									lastSeen: "2026-12-21T00:45:00Z",
								},
							],
						})
					case "list_error_issues":
						return reply({
							compact: true,
							total: 0,
							filters: { includeArchived: false, limit: 50 },
							issues: [],
						})
					case "list_maple_feedback":
						return reply({
							limit: 20,
							filters: {},
							reports: [
								{
									id: "afb_999",
									orgId: "org_demo",
									userId: "user_demo",
									kind: "bug",
									impact: "degraded",
									summary: "Chart tooltip clipped",
									reason: "hard to read",
									details: null,
									relatedTo: "web/charts",
									agentType: "coding_agent",
									agentName: "claude-code",
									agentModel: null,
									agentVersion: null,
									source: "mcp",
									createdAt: "2026-12-20T15:00:00Z",
								},
							],
						})
					case "list_alert_incidents":
						return reply({
							incidents: [],
							total: 0,
							openCount: 0,
							resolvedCount: 0,
							recentlyResolvedCount: 0,
						})
					case "search_console_pages":
					case "search_console_queries":
						return Response.json({
							jsonrpc: "2.0",
							id,
							result: {
								isError: true,
								content: [
									{
										type: "text",
										text: `No Search Console site at ${req.url}`,
									},
								],
							},
						})
					default:
						return new Response("unexpected tool", { status: 400 })
				}
			},
		})

		try {
			const apiUrl = `http://127.0.0.1:${server.port}`
			const result = await runCli(["--limit", "3"], {
				MAPLE_API_URL: apiUrl,
				MAPLE_API_TOKEN: fakeToken,
			})
			expect(result.exitCode).toBe(0)
			expect(result.stdout).toContain("1. ERRORS")
			expect(result.stdout).toContain("DbTimeoutError")
			expect(result.stdout).toContain("2. CUSTOMER FEEDBACK")
			expect(result.stdout).toContain("Chart tooltip clipped")
			expect(result.stdout).toContain("3. ALERTS")
			expect(result.stdout).toContain("All quiet.")
			expect(result.stdout).toContain("4. SEARCH CONSOLE OUTLIERS — Unavailable:")

			const combined = `${result.stdout}\n${result.stderr}`
			expect(combined).not.toContain(fakeToken)
			expect(combined).not.toContain(apiUrl)
			expect(combined).not.toContain("/mcp")
			expect(combined).not.toContain("Authorization")
			expect(calledTools.every((t) => isReadOnlyTriageTool(t))).toBe(true)
		} finally {
			await server.stop(true)
		}
	})

	test("exits 1 with clean sanitized error on 401 without printing token or MCP URL", async () => {
		const fakeToken = "maple_ak_rejectedToken12345"
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch() {
				return new Response("forbidden", { status: 401 })
			},
		})

		try {
			const apiUrl = `http://127.0.0.1:${server.port}`
			const result = await runCli([], {
				MAPLE_API_URL: apiUrl,
				MAPLE_API_TOKEN: fakeToken,
			})
			expect(result.exitCode).toBe(1)
			expect(result.stderr).toContain("Authentication failed")
			const combined = `${result.stdout}\n${result.stderr}`
			expect(combined).not.toContain(fakeToken)
			expect(combined).not.toContain(apiUrl)
			expect(combined).not.toContain("/mcp")
		} finally {
			await server.stop(true)
		}
	})

	test("produces valid --json when messages contain quoted URLs and resolves merged aliases via v2", async () => {
		const fakeToken = "maple_ak_jsonRegressionToken42"
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req): Promise<Response> {
				const url = new URL(req.url)
				if (req.headers.get("authorization") !== `Bearer ${fakeToken}`) {
					return new Response("unauthorized", { status: 401 })
				}
				if (req.method === "GET" && url.pathname === "/v2/error_issues") {
					return Response.json({
						object: "list",
						data: [
							{
								fingerprint_hash: "canonical_999",
								fingerprint_hashes: ["canonical_999", "merged_alias_777"],
								service_name: "maple-api",
								workflow_state: "triage",
								severity: "high",
								regression_count: 2,
								has_open_incident: true,
							},
						],
					})
				}
				if (url.pathname !== "/mcp") {
					return new Response("not found", { status: 404 })
				}
				const rawBody: unknown = await req.json()
				const id = numberField(rawBody, "id") ?? 1
				const tool = stringField(recordField(rawBody, "params"), "name") ?? ""
				const reply = (structuredContent: unknown) =>
					Response.json({
						jsonrpc: "2.0",
						id,
						result: { content: [{ type: "text", text: "ok" }], structuredContent },
					})

				switch (tool) {
					case "find_errors":
						return reply({
							timeRange: { start: "2026-12-20T00:00:00Z", end: "2026-12-21T00:00:00Z" },
							identity: "all",
							totals: { occurrences: 15, fingerprints: 1, noExceptionCount: 0 },
							errors: [
								{
									fingerprintHash: "merged_alias_777",
									label: "FetchError",
									sampleMessage: 'Failed to fetch "https://example.com/docs"',
									count: 15,
									affectedServicesCount: 1,
									lastSeen: "2026-12-21T00:45:00Z",
								},
							],
						})
					case "list_error_issues":
						return reply({
							compact: true,
							total: 0,
							filters: { includeArchived: false, limit: 50 },
							issues: [],
						})
					case "list_maple_feedback":
						return reply({ limit: 200, filters: {}, reports: [] })
					case "list_alert_incidents":
						return reply({
							incidents: [],
							total: 0,
							openCount: 0,
							resolvedCount: 0,
							recentlyResolvedCount: 0,
						})
					default:
						return Response.json({
							jsonrpc: "2.0",
							id,
							result: { isError: true, content: [{ type: "text", text: "not connected" }] },
						})
				}
			},
		})

		try {
			const apiUrl = `http://127.0.0.1:${server.port}`
			const result = await runCli(["--json"], {
				MAPLE_API_URL: apiUrl,
				MAPLE_API_TOKEN: fakeToken,
			})
			expect(result.exitCode).toBe(0)
			const parsed: unknown = JSON.parse(result.stdout)
			const errorsSection = recordField(parsed, "errors")
			expect(stringField(errorsSection, "status")).toBe("ok")
			const errorsData = recordField(errorsSection, "data")
			const topGroups = arrayField(errorsData, "topGroups")
			const top = topGroups?.[0]
			expect(stringField(top, "sampleMessage")).toBe('Failed to fetch "[redacted-url]"')
			expect(stringField(top, "serviceName")).toBe("maple-api")
			expect(numberField(top, "regressionCount")).toBe(2)
			expect(isRecord(top) && top.hasOpenIncident === true).toBe(true)
			expect(result.stdout).not.toContain("https://example.com/docs")
			expect(result.stdout).not.toContain(fakeToken)
			expect(result.stdout).not.toContain(apiUrl)
		} finally {
			await server.stop(true)
		}
	})
})
