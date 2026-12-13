// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the error issue page shows, as the Foldkit page's view tests held it: the stats' trend
// lines, what an analyst is and is not offered, the stack trace's toggles, and the helpers the
// occurrences table, the rail and the attach dialog read.
import { ErrorIssueFingerprintGrouping, ErrorIssueSampleTrace } from "@maple/domain/http"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { componentHtml, effectUiHtml } from "@maple/views/testing/render"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { errorIssueDetailFromV2 } from "../../data/error-issues"
import { githubOf, typedPullRequestUrl } from "./AttachDialog"
import { ALERT_KIND, GITHUB_CONNECTED, ISSUE_ID, ISSUE_NOW, issueDetail, stackOf } from "./fixture-wire"
import { issueFixtureLayer, issueFixtureProps, seededIssuePage } from "./fixtures"
import { ISSUE_STATES, type IssueState } from "./issue-states"
import { coverageOf, affectedUserHref } from "./view-affected-users"
import { occurrencePointsOf } from "./view-chart"
import { ruleLabel } from "./view-grouping"
import { IssueStats, type StatInputs, stackIdentityOf } from "./view-overview"
import { occurrenceColumnsOf, OccurrencesTable } from "./view-tables"

/** The rendered text, tags dropped and runs of space folded. */
const textOf = (html: string) => Str.trim(Str.replace(/\s+/g, " ")(Str.replace(/<[^>]*>/g, " ")(html)))

const stateOf = (name: string): IssueState =>
	Arr.findFirst(ISSUE_STATES, ([candidate]) => candidate === name).pipe((found) =>
		found._tag === "Some" ? found.value[1] : { answers: {} },
	)

const htmlOf = (state: IssueState) =>
	componentHtml(
		seededIssuePage(state.seed ?? {}),
		issueFixtureProps("org_view", ISSUE_ID, state.search ?? {}, {
			requiresSession: state.analyst ?? false,
		}),
		issueFixtureLayer(state.answers),
	)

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

const NO_HISTORY = {
	last_regressed_at: null,
	last_resolved_at: null,
	regression_count: 0,
	snooze_until: null,
}

describe("issue stats", () => {
	it("a surge reads its rate in counts, a drop reads Fading, the middle reads Steady", async () => {
		expect(await statsText(NO_HISTORY, inputs(3.2, 960))).toContain("~64/15m now, ~20 usual")
		expect(await statsText(NO_HISTORY, inputs(0.3, 90))).toContain("Fading, 0.3x the usual rate")
		expect(await statsText(NO_HISTORY, inputs(1.1, 90))).toContain("Steady in this window")
	})

	it("a window too thin to call says nothing about the trend", async () => {
		const text = await statsText(NO_HISTORY, inputs(null, 3))
		expect(text).not.toContain("Steady in this window")
		expect(text).not.toContain("usual rate")
	})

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

	it("an alert issue has no window events tile, so no claim about a window it never read", async () => {
		const text = await statsText(ALERT_KIND, inputs(null, 0))
		expect(text).not.toContain("Quiet in this window")
		expect(text).not.toContain("Events ·")
		expect(text).toContain("All time")
	})
})

describe("error issue for an analyst", () => {
	it("the rail reads state and severity, offers no pick, and locks claim; a member picks and claims", async () => {
		const analyst = await htmlOf(stateOf("loaded-analyst"))
		expect(analyst).not.toContain('role="combobox"')
		// Claim is drawn disabled inside the lock that says who can use it.
		expect(analyst).toMatch(/<button [^>]*disabled=""[^>]*>Claim/)
		expect(textOf(analyst)).not.toContain("Start investigation")
		const member = await htmlOf(stateOf("loaded"))
		expect(member).toContain('id="issue-status-trigger"')
		expect(member).not.toMatch(/<button [^>]*disabled=""[^>]*>Claim/)
		expect(textOf(member)).toContain("Start investigation")
		expect(textOf(member)).toContain("Copy prompt")
	})

	it("the activity tab keeps the timeline and has no comment box; a member's has one", async () => {
		const analyst = await htmlOf(stateOf("activity-analyst"))
		expect(textOf(analyst)).toContain("triage → in_progress")
		expect(analyst).not.toContain('id="comment-input"')
		const member = await htmlOf(stateOf("activity"))
		expect(member).toContain('id="comment-input"')
	})
})

describe("issue stack trace", () => {
	it("rows flipped on another stack do not carry over to the one on screen", async () => {
		const resolved = stateOf("stack-resolved")
		const other = errorIssueDetailFromV2(issueDetail(stackOf("partial")))
		const stale = await htmlOf({
			...resolved,
			seed: {
				...resolved.seed,
				stackIdentity: stackIdentityOf(other.latestStacktrace, other.latestStack),
				stackToggles: ["frame-1"],
				isShowingRawStack: true,
			},
		})
		expect(stale).toBe(await htmlOf(resolved))
	})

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
	it("samples that agree show no service, message or environment column; differing values bring theirs back", () => {
		expect(occurrenceColumnsOf([sample({}), sample({})])).toEqual({
			service: false,
			message: false,
			environment: false,
			release: false,
			user: false,
		})
		expect(
			occurrenceColumnsOf([
				sample({ serviceName: "api", deploymentEnv: "staging" }),
				sample({ exceptionMessage: "user 42 not found" }),
			]),
		).toMatchObject({ service: true, message: true, environment: true })
	})

	it("one sample with a release or a user is enough for its column", () => {
		expect(
			occurrenceColumnsOf([sample({ serviceVersion: "1.4.2", userId: "usr_1" }), sample({})]),
		).toMatchObject({
			release: true,
			user: true,
		})
	})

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
	})

	it("a v2 sample with null ids reads as no trace and no span", () => {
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
		expect(
			Arr.map(detail.sampleTraces, (trace) => [
				Option.getOrNull(trace.traceId),
				Option.getOrNull(trace.spanId),
			]),
		).toEqual([
			["4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"],
			[null, null],
		])
	})

	const window = {
		startMs: Date.UTC(2026, 10, 1, 9),
		endMs: Date.UTC(2026, 10, 1, 12),
		bucketMs: 3_600_000,
		bucketSeconds: 3600,
	}

	it("one busy bucket comes back among the window's quiet ones", () => {
		const points = occurrencePointsOf([{ bucket: "2026-11-01T10:00:00.000Z", count: 7 }], window)
		expect(Arr.map(points, (point) => [point.bucket, point.count])).toEqual([
			["2026-11-01T09:00:00.000Z", 0],
			["2026-11-01T10:00:00.000Z", 7],
			["2026-11-01T11:00:00.000Z", 0],
		])
	})

	it("a window that starts inside a bucket keeps that bucket's count", () => {
		const points = occurrencePointsOf([{ bucket: "2026-11-01T09:00:00.000Z", count: 3 }], {
			...window,
			startMs: window.startMs + 5 * 60_000,
		})
		expect(points[0]).toEqual({ bucket: "2026-11-01T09:00:00.000Z", count: 3 })
		expect(points).toHaveLength(3)
	})
})

describe("affected users", () => {
	it("coverage is the share of hits that named a user, with no value over a window without hits", () => {
		expect(coverageOf({ hits: 8, hitsWithUser: 6 })).toBe(0.75)
		expect(coverageOf({ hits: 0, hitsWithUser: 0 })).toBeNull()
	})

	it("a user link opens the user page over the issue page's window", () => {
		expect(affectedUserHref("user/42", { timePreset: "24h", tab: "activity" })).toBe(
			"/users/user/42?timePreset=24h",
		)
	})
})

describe("attach and grouping helpers", () => {
	it("a typed reference is a #number of the repository, a bare number, or a full pull request URL", () => {
		expect(typedPullRequestUrl("#412", "acme/shop")).toBe("https://github.com/acme/shop/pull/412")
		expect(typedPullRequestUrl("412", "acme/shop")).toBe("https://github.com/acme/shop/pull/412")
		expect(typedPullRequestUrl("#412", null)).toBeNull()
		expect(typedPullRequestUrl("https://github.com/acme/api/pull/9", null)).toBe(
			"https://github.com/acme/api/pull/9",
		)
		expect(typedPullRequestUrl("  ", "acme/shop")).toBeNull()
	})

	it("the picker's repository is the pick, else the suggestion the org has, else the first", () => {
		const names = Arr.map(GITHUB_CONNECTED.repositories, (repo) => repo.fullName)
		expect(githubOf(GITHUB_CONNECTED, null, null).repository).toBe(names[0])
		expect(githubOf(GITHUB_CONNECTED, names[1] ?? null, null).repository).toBe(names[1] ?? names[0])
		expect(githubOf(GITHUB_CONNECTED, "acme/not-installed", null).repository).toBe(names[0])
		expect(githubOf(GITHUB_CONNECTED, null, "acme/picked").repository).toBe("acme/picked")
		expect(githubOf(null, null, null)).toEqual({ isConnected: false, repository: null, repositories: [] })
	})

	it("grouping rules read in plain words, naming the function a type-function key read", () => {
		const fingerprint = (
			fields: Partial<ConstructorParameters<typeof ErrorIssueFingerprintGrouping>[0]>,
		) =>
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
		expect(
			ruleLabel(fingerprint({ rule: "type-function", frames: ["    at acquire (db/pool.ts:42:7)"] })),
		).toBe("Same type, first function acquire")
		expect(ruleLabel(fingerprint({ rule: "org-rule", orgRule: "Pool timeouts" }))).toBe(
			"Org rule: Pool timeouts",
		)
		expect(ruleLabel(fingerprint({ rule: null }))).toBe("Not keyed yet")
	})
})
