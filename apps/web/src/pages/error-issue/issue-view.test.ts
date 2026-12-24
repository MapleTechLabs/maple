// What the error issue page shows, as the Foldkit page's view tests held it: the stats' trend
// lines, what an analyst is and is not offered, the stack trace's toggles, and the helpers the
// occurrences table, the rail and the attach dialog read.
import {
	ErrorIssueEventsResponse,
	ErrorIssueFingerprintGrouping,
	ErrorIssueSampleTrace,
	ErrorIssueVerificationsResponse,
} from "@maple/domain/http"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { componentHtml, effectUiHtml } from "@maple/views/testing/render"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { errorIssueDetailFromV2 } from "../../data/error-issues"
import type { Platform } from "../../root/shell/shortcuts"
import { renderPayload } from "./activity-format"
import { githubOf, typedPullRequestUrl } from "./AttachDialog"
import {
	AFFECTED_USERS,
	GITHUB_CONNECTED,
	ISSUE_ID,
	ISSUE_NOW,
	ISSUE_UUID,
	issueDetail,
	NO_ESCALATIONS,
	NO_PULL_REQUESTS,
	NO_VERIFICATIONS,
	VERIFICATIONS,
} from "./fixture-wire"
import { issueFixtureLayer, issueFixtureProps, seededIssuePage } from "./fixtures"
import { windowSearchOf } from "./issue-data"
import { ISSUE_STATES, type IssueState } from "./issue-states"

import { affectedUserHref } from "./view-affected-users"
import { ruleLabel } from "./view-grouping"
import { IssueStats, type StatInputs } from "./view-overview"
import { occurrenceColumnsOf, OccurrencesTable } from "./view-tables"

/** The rendered text, tags dropped and runs of space folded. */
const textOf = (html: string) => Str.trim(Str.replace(/\s+/g, " ")(Str.replace(/<[^>]*>/g, " ")(html)))

const stateOf = (name: string): IssueState =>
	Arr.findFirst(ISSUE_STATES, ([candidate]) => candidate === name).pipe((found) =>
		found._tag === "Some" ? found.value[1] : { answers: {} },
	)

const htmlOf = (state: IssueState, options: Readonly<{ platform?: Platform }> = {}) =>
	componentHtml(
		seededIssuePage(state.seed ?? {}),
		issueFixtureProps("org_view", ISSUE_ID, state.search ?? {}, {
			requiresSession: state.analyst ?? false,
			...Option.match(Option.fromUndefinedOr(options.platform), {
				onNone: () => undefined,
				onSome: (platform) => ({ platform }),
			}),
		}),
		issueFixtureLayer(state.answers),
	)

// Warm the lazy markdown parser chunk before componentHtml's settle window runs under parallel CI load.
beforeAll(async () => {
	await import("../../kit/markdown-parse")
})

const issueWith = (overrides: Readonly<Record<string, unknown>>) =>
	errorIssueDetailFromV2(issueDetail(overrides)).issue

const inputs = (surge: number | null, windowCount: number): StatInputs => ({
	windowCount,
	windowLabel: "12h",
	buckets: { label: "15m", count: 48, total: windowCount },
	surge,
	timeZone: "UTC",
	nowMs: ISSUE_NOW,
})

const statsText = (overrides: Readonly<Record<string, unknown>>, stat: StatInputs) =>
	effectUiHtml((h) => IssueStats(h, issueWith(overrides), stat)).then(textOf)

describe("issue stats", () => {
	it("a fix after the last regression reads as holding, not as the old regression", async () => {
		const held = await statsText(
			{ last_regressed_at: "2026-09-29T10:00:00.000Z", last_resolved_at: "2026-09-30T10:00:00.000Z" },
			inputs(null, 3),
		)
		expect(held).toContain("fix held since")
		expect(held).not.toContain("regressed")
		const regressed = await statsText(
			{ last_regressed_at: "2026-09-30T12:00:00.000Z", last_resolved_at: "2026-09-30T10:00:00.000Z" },
			inputs(null, 3),
		)
		expect(regressed).toContain("regressed")
	})
})

describe("error issue for an analyst", () => {
	it("the activity tab keeps the timeline and has no comment box; a member's has one", async () => {
		const analyst = await htmlOf(stateOf("activity-analyst"))
		expect(textOf(analyst)).toContain("triage → in_progress")
		expect(analyst).not.toContain('id="comment-input"')
		const member = await htmlOf(stateOf("activity"))
		expect(member).toContain('id="comment-input"')
		// Existing fixture agent note renders **resolvePlan** as bold rather than raw asterisks.
		expect(member).toContain('data-streamdown="strong">resolvePlan</span>')
		expect(member).not.toContain("**resolvePlan**")
	})
})

const activityEvents = (
	entries: ReadonlyArray<Readonly<{ type: string; payload: Readonly<Record<string, unknown>> }>>,
) =>
	Schema.decodeUnknownSync(ErrorIssueEventsResponse)({
		events: Arr.map(entries, (entry, index) => ({
			id: `0199a008-0000-7000-8000-0000000000${String(index + 10)}`,
			issueId: ISSUE_UUID,
			actor: {
				id: "0199a005-0000-7000-8000-000000000002",
				type: "user",
				userId: "user_2abc",
				agentName: null,
				model: null,
				capabilities: [],
				lastActiveAt: null,
			},
			type: entry.type,
			fromState: null,
			toState: null,
			payload: entry.payload,
			createdAt: `2026-11-01T10:${String(index + 10)}:00.000Z`,
		})),
	})

const activityHtmlWith = (
	entries: ReadonlyArray<Readonly<{ type: string; payload: Readonly<Record<string, unknown>> }>>,
	options: Readonly<{ platform?: Platform }> = {},
) =>
	htmlOf(
		{
			search: { tab: "activity" },
			answers: {
				detail: Effect.succeed(issueDetail()),
				affectedUsers: Effect.succeed(AFFECTED_USERS),
				events: Effect.succeed(activityEvents(entries)),
				escalations: Effect.succeed(NO_ESCALATIONS),
				pullRequests: Effect.succeed(NO_PULL_REQUESTS),
				verifications: Effect.succeed(NO_VERIFICATIONS),
				investigations: Effect.succeed([]),
				anomalies: Effect.succeed([]),
				githubStatus: Effect.succeed(GITHUB_CONNECTED),
			},
			seed: { isRightRailMounted: true },
		},
		options,
	)

it("pull requests that failed to load are not read as none", async () => {
	const [none, failed] = await Promise.all([
		htmlOf(stateOf("awaiting-fix")),
		htmlOf(stateOf("pull-requests-failed")),
	])
	expect(none).toContain("Attach the pull request that fixes this")
	expect(failed).toContain("load the pull requests")
	expect(failed).not.toContain("Attach the pull request that fixes this")
	expect(failed).not.toContain("No pull request is attached")
})

it("says an earlier investigation may exist when the list failed to load", async () => {
	const [none, failed] = await Promise.all([
		htmlOf(stateOf("loaded")),
		htmlOf(stateOf("investigations-failed")),
	])
	expect(none).toContain("writes up a diagnosis")
	expect(failed).toContain("check for an earlier investigation")
	// The note asks for a reload first, so the button cannot start a second one meanwhile.
	const startButton = /<button[^>]*>(?:(?!<\/button>).)*Start investigation/s
	expect(startButton.exec(none)?.[0]).not.toMatch(/^<button[^>]*\sdisabled(?!:)/)
	expect(startButton.exec(failed)?.[0]).toMatch(/^<button[^>]*\sdisabled(?!:)/)
})

it("says a human closes a verified fix only when its verdict left the issue open", async () => {
	const verified = (severity: string, workflow_state: string, autoClosed?: boolean) =>
		htmlOf({
			...stateOf("verification"),
			answers: {
				...stateOf("verification").answers,
				detail: Effect.succeed(issueDetail({ severity, workflow_state })),
				verifications: Effect.succeed(
					new ErrorIssueVerificationsResponse({
						verifications: Arr.map(VERIFICATIONS.verifications, (verification) => ({
							...verification,
							status: "verified" as const,
						})),
					}),
				),
				...Option.match(Option.fromUndefinedOr(autoClosed), {
					onNone: () => undefined,
					onSome: (autoClosed) => ({
						events: Effect.succeed(
							activityEvents(
								Arr.map(VERIFICATIONS.verifications, ({ id }) => ({
									type: "verification_verdict" as const,
									payload: { verificationId: id, verdict: "verified", autoClosed },
								})),
							),
						),
					}),
				}),
			},
		})
	const [high, medium, dropped, lowered, raised, unread] = await Promise.all([
		verified("high", "in_progress", false),
		verified("medium", "in_progress", true),
		verified("high", "wontfix", false),
		// The severity changed after the verdict, which still decides.
		verified("medium", "in_progress", false),
		verified("high", "triage", true),
		// Its event is not among the loaded ones, so nothing says who closes it.
		verified("high", "in_progress"),
	])
	expect(high).toContain("This one stays open until you do")
	expect(medium).not.toContain("This one stays open until you do")
	expect(dropped).not.toContain("This one stays open until you do")
	expect(lowered).toContain("This one stays open until you do")
	expect(raised).not.toContain("This one stays open until you do")
	expect(unread).not.toContain("This one stays open until you do")
})

it("lists the issue's incidents as its history, not as the window's", async () => {
	const html = await htmlOf({
		...stateOf("loaded"),
		answers: { ...stateOf("loaded").answers, detail: Effect.succeed(issueDetail({ incidents: [] })) },
	})
	expect(html).toContain("None yet. An incident opens when")
})

it("another issue opens over the window this page shows, on its own first tab", () => {
	expect(windowSearchOf({ timePreset: "7d", tab: "grouping" })).toEqual({ timePreset: "7d" })
})

it("an affected user's link carries the window the issue shows, its default too", () => {
	expect(affectedUserHref("ada", {})).toContain("timePreset=12h")
	expect(affectedUserHref("ada", { timePreset: "24h" })).toContain("timePreset=24h")
	const picked = affectedUserHref("ada", {
		startTime: "2026-10-01 10:00:00",
		endTime: "2026-10-01 11:00:00",
	})
	expect(picked).toContain("startTime=")
	expect(picked).not.toContain("timePreset")
})

describe("error issue activity markdown", () => {
	it("renders bold, italic, inline code, fenced code blocks, lists, safe links, and line breaks", async () => {
		const body = Arr.join(
			[
				"Checked **resolvePlan** and *trial* fallback at 14:03 UTC.",
				"Second line with `plan.ts:42:28` inline code.",
				"",
				"See [PR #412](https://github.com/acme/subscriptions/pull/412) or [related](/errors/issues/iss_2).",
				"",
				"- First bullet",
				"- Second bullet",
				"",
				"3. Step three",
				"4. Step four",
				"",
				"```ts",
				"const plan = sub?.plan ?? 'trial'",
				"```",
				"",
				"```",
				"plain fence line",
				"```",
				"",
				"> ```json",
				'> {"timeout":30}',
				"> ```",
			],
			"\n",
		)
		const html = await activityHtmlWith([
			{ type: "comment", payload: { body } },
			{ type: "comment", payload: { body: "    const a = 1\n    const b = 2" } },
			{ type: "verification_verdict", payload: { verdict: "verified", autoClosed: true } },
		])

		expect(html).toContain('data-streamdown="strong">resolvePlan</span>')
		expect(html).toContain("<em>trial</em>")
		expect(html).toContain("14:03 UTC.")
		expect(html).toContain(
			'<code class="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-sm" data-streamdown="inline-code">plan.ts:42:28</code>',
		)
		expect(html).toContain("<br>")
		expect(html).toContain(
			'data-streamdown="link" href="https://github.com/acme/subscriptions/pull/412" rel="noopener noreferrer" target="_blank"',
		)
		expect(html).toContain(
			'data-streamdown="link" href="/errors/issues/iss_2" rel="noopener noreferrer" target="_blank"',
		)
		expect(html).toContain('data-streamdown="unordered-list"')
		expect(html).toContain('data-streamdown="ordered-list" start="3"')
		expect(html).toContain('data-language="ts" data-streamdown="code-block"')
		expect(html).toContain("const plan = sub?.plan ?? 'trial'")
		expect(html).toContain("plain fence line")
		// Quoted JSON fence preserves exact colons without inserting backslashes.
		expect(html).toContain('data-streamdown="blockquote"')
		expect(html).toContain('{"timeout":30}')
		expect(html).not.toContain('{"timeout"\\:30}')
		// Leading 4-space indented code block renders as a code block.
		expect(html).toContain("const a = 1")
		expect(html).toContain("const b = 2")
		// No dead code-block action buttons when the comment view passes no code actions.
		expect(html).not.toContain('data-streamdown="code-block-actions"')
		// Bare code fence without actions omits an empty header bar.
		expect(html).not.toContain('data-language="" data-streamdown="code-block-header"')
		// Verification verdict headline renders bold rather than raw asterisks.
		expect(html).toContain('data-streamdown="strong">The fix holds.</span>')
		expect(html).not.toContain("**The fix holds.**")
	})

	it("neutralizes raw HTML and unsafe URL schemes without rendering executable tags or links", async () => {
		const payloads = [
			"Alert <script>alert(1)</script> here",
			"Image <img src=x onerror=alert(1)> here",
			"Click [evil](javascript:alert(1))",
			"Click [smuggled](<java script:alert(1)>)",
			"Click [data](data:text/html,<script>alert(1)</script>)",
			"Click [vb](vbscript:msgbox(1))",
			"Click [proto](//evil.example/phish)",
			"Click [slash-backslash](/\\evil.example/phish)",
			"Click [backslashes](\\\\evil.example/phish)",
			"Click [backslash-slash](\\\\/evil.example/phish)",
			"![bad](javascript:alert(1))",
		]
		const html = await activityHtmlWith(
			Arr.map(payloads, (body) => ({ type: "comment", payload: { body } })),
		)

		expect(html).not.toContain("<script")
		expect(html).not.toContain("<img")
		expect(html).not.toMatch(/<[^>]*\bonerror\s*=/i)
		expect(html).not.toContain('href="javascript:')
		expect(html).not.toContain('href="data:')
		expect(html).not.toContain('href="vbscript:')
		expect(html).not.toContain('href="//evil.example')
		expect(html).not.toContain('href="/\\evil.example')
		expect(html).not.toContain('href="\\\\evil.example')
		expect(html).not.toContain('href="\\/evil.example')
		expect(html).not.toContain('data-streamdown="link"')
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
		expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;")
	})

	it("formats the composer submit shortcut hint for macOS, Windows, and Linux", async () => {
		const mac = await activityHtmlWith([], { platform: "mac" })
		expect(mac).toContain(">⌘</kbd>")
		expect(mac).toContain(">↵</kbd>")
		expect(mac).not.toContain(">Ctrl</kbd>")

		for (const platform of ["windows", "linux"] as const) {
			const nonMac = await activityHtmlWith([], { platform })
			expect(nonMac).toContain(">Ctrl</kbd>")
			expect(nonMac).toContain(">↵</kbd>")
			expect(nonMac).not.toContain(">⌘</kbd>")
		}
	})
})

it("the known builds say what they are, on the value as well as the row", async () => {
	const html = await htmlOf({
		answers: { detail: Effect.succeed(issueDetail({ resolved_versions: ["1.4.0", "1.4.1"] })) },
	})
	expect(textOf(html)).toContain("Known builds")
	const title = "so errors from them do not reopen it: 1.4.0, 1.4.1"
	expect(Str.split(title)(html)).toHaveLength(3)
	expect(html).not.toContain('title="1.4.0, 1.4.1"')
})

it("the activity says until when an issue was snoozed", () => {
	const [snoozed, unsnoozed] = activityEvents([
		{ type: "snooze", payload: { snoozeUntil: Date.UTC(2027, 0, 1), note: "after the freeze" } },
		{ type: "unsnooze", payload: {} },
	]).events
	if (snoozed === undefined || unsnoozed === undefined) throw new Error("two events")
	expect(renderPayload(snoozed)).toBe("until 2027-01-01T00:00:00.000Z: after the freeze")
	expect(renderPayload(unsnoozed)).toBe("suppressed with no end date")
})

describe("issue stack trace", () => {
	it("a mapped stack says so; a missing map names the command to upload one", async () => {
		expect(textOf(await htmlOf(stateOf("stack-resolved")))).toContain("Source mapped")
		const missing = textOf(await htmlOf(stateOf("stack-missing-map")))
		expect(missing).toContain("maple sourcemaps upload")
		expect(missing).toContain("Full stack trace")
	})
})

const decodeSample = Schema.decodeUnknownSync(ErrorIssueSampleTrace)
const sample = (overrides: Readonly<Record<string, unknown>>) =>
	decodeSample({
		traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
		spanId: "00f067aa0ba902b7",
		serviceName: "checkout-api",
		timestamp: "2026-11-01T12:00:00.000Z",
		exceptionMessage: "upstream timed out",
		durationMicros: 1500,
		deploymentEnv: "production",
		serviceVersion: "",
		userId: "",
		...overrides,
	})

describe("occurrences", () => {
	const tableHtml = (traces: ReadonlyArray<ErrorIssueSampleTrace>) =>
		effectUiHtml((h) =>
			OccurrencesTable(
				h,
				traces,
				{ nowMs: Date.UTC(2026, 10, 1, 12, 5), timeZone: "UTC" },
				{ columns: occurrenceColumnsOf(traces), userHref: (userId) => `/users/${userId}` },
			),
		)
	/** The body rows' HTML, the header row dropped. */
	const rowsOf = (html: string) =>
		Arr.drop(
			Option.getOrElse(Str.match(/<tr[\s\S]*?<\/tr>/g)(html), (): ReadonlyArray<string> => []),
			1,
		)

	it("a sample with no span shows no trace link and no duration, beside one that has both", async () => {
		const onSpan = sample({})
		// What an exception recorded on a log leaves: no span, with or without a trace id.
		const noSpan = sample({ spanId: null, durationMicros: 0 })
		const noTrace = sample({ traceId: null, spanId: null, durationMicros: 0 })
		const [spanRow = "", noSpanRow = "", noTraceRow = ""] = rowsOf(
			await tableHtml([onSpan, noSpan, noTrace]),
		)

		expect(spanRow).toContain('aria-label="Open trace 4bf92f3577b34da6a3ce929d0e0e4736"')
		// It opens on the span that failed.
		expect(spanRow).toMatch(/href="[^"]*spanId=/)
		expect(textOf(spanRow)).toContain("1.5ms")
		// The row recorded on a span renders as it does in a table of such rows alone.
		expect(rowsOf(await tableHtml([onSpan]))).toEqual([spanRow])

		for (const row of [noSpanRow, noTraceRow]) {
			expect(row).not.toBe("")
			expect(row).not.toContain("<a")
			expect(row).not.toContain("Open trace")
			expect(row).not.toContain("cursor-pointer")
			expect(textOf(row)).not.toMatch(/\d\s?(ms|s|µs)\b/)
			// Time, then the muted empty mark in both the Duration and the Trace cell.
			expect(Str.endsWith(`ago ${EMPTY_VALUE} ${EMPTY_VALUE}`)(textOf(row))).toBe(true)
		}

		// a v2 sample with null ids reads as no trace and no span
		const wire = {
			service_name: "checkout-api",
			timestamp: "2026-11-01T12:00:00.000Z",
			exception_message: "upstream timed out",
		}
		const detail = errorIssueDetailFromV2(
			issueDetail({
				sample_traces: [
					{
						...wire,
						trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
						span_id: "00f067aa0ba902b7",
						duration_micros: 1500,
					},
					{ ...wire, trace_id: null, span_id: null, duration_micros: 0 },
				],
			}),
		)
		expect
			.soft(
				Arr.map(detail.sampleTraces, (trace) => [
					Option.getOrNull(trace.traceId),
					Option.getOrNull(trace.spanId),
				]),
			)
			.toEqual([
				["4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"],
				[null, null],
			])
	})
})

it("attach and grouping helpers", () => {
	// a typed reference is a #number of the repository, a bare number, or a full pull request URL
	expect.soft(typedPullRequestUrl("#412", "acme/shop")).toBe("https://github.com/acme/shop/pull/412")
	expect.soft(typedPullRequestUrl("412", "acme/shop")).toBe("https://github.com/acme/shop/pull/412")
	expect.soft(typedPullRequestUrl("#412", null)).toBeNull()
	expect
		.soft(typedPullRequestUrl("https://github.com/acme/api/pull/9", null))
		.toBe("https://github.com/acme/api/pull/9")
	expect.soft(typedPullRequestUrl("  ", "acme/shop")).toBeNull()

	// the picker's repository is the pick, else the suggestion the org has, else the first
	const names = Arr.map(GITHUB_CONNECTED.repositories, (repo) => repo.fullName)
	expect.soft(githubOf(GITHUB_CONNECTED, null, null).repository).toBe(names[0])
	expect.soft(githubOf(GITHUB_CONNECTED, names[1] ?? null, null).repository).toBe(names[1] ?? names[0])
	expect.soft(githubOf(GITHUB_CONNECTED, "acme/not-installed", null).repository).toBe(names[0])
	expect.soft(githubOf(GITHUB_CONNECTED, null, "acme/picked").repository).toBe("acme/picked")
	expect
		.soft(githubOf(null, null, null))
		.toEqual({ isConnected: false, repository: null, repositories: [] })

	// grouping rules read in plain words, naming the function a type-function key read
	const fingerprint = (fields: Partial<ConstructorParameters<typeof ErrorIssueFingerprintGrouping>[0]>) =>
		new ErrorIssueFingerprintGrouping({
			fingerprintHash: "111",
			source: "primary",
			rule: "type-message",
			orgRule: null,
			pinned: false,
			exceptionType: "ConnectionTimeout",
			messageSignature: "timed out acquiring a connection",
			frames: [],
			skippedFrames: [],
			customKey: null,
			sampledAt: null,
			...fields,
		})
	expect
		.soft(ruleLabel(fingerprint({ rule: "type-function", frames: ["    at acquire (db/pool.ts:42:7)"] })))
		.toBe("Same type, first function acquire")
	expect
		.soft(ruleLabel(fingerprint({ rule: "org-rule", orgRule: "Pool timeouts" })))
		.toBe("Organization rule: Pool timeouts")
	expect.soft(ruleLabel(fingerprint({ rule: null }))).toBe("Not keyed yet")
})
