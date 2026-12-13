import type { StatusPageComponentStatus } from "@maple/primitives"
import {
	DEFAULT_STATUS_PAGE_THEME,
	type StatusPageFreshness,
	type StatusPageSnapshot,
	type StatusPageTheme,
} from "@maple/domain/status-page"
import { DateTime, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	FIXTURE_NOW,
	fixtureComponentId,
	makeComponent,
	makeDays,
	makeIncident,
	makeSnapshot,
} from "./fixtures"
import {
	previewSnapshot,
	renderAtomFeed,
	renderBadgeSvg,
	renderManagePage,
	renderPage,
	renderRssFeed,
	renderStatusJson,
} from "./index"
import { DAY_STATE_LETTER } from "./script"

/** The text after the first `open`, up to the next `close`; "" when `open` is absent. */
const between = (text: string, open: string, close: string): string =>
	Option.match(Arr.get(Str.split(open)(text), 1), {
		onNone: () => "",
		onSome: (after) => Str.split(close)(after)[0],
	})

/** Capture `group` of the first match of `regex`; "" when there is none. */
const captured = (text: string, regex: RegExp, group: number): string =>
	Str.match(regex)(text).pipe(
		Option.flatMapNullishOr((found) => found[group]),
		Option.getOrElse(() => ""),
	)

/** Every match of a global `regex`. */
const allMatches = (text: string, regex: RegExp): ReadonlyArray<RegExpMatchArray> =>
	Arr.fromIterable(Str.matchAll(regex)(text))

const HOSTILE = `<script>alert("x")</script>&'`
const live: StatusPageFreshness = { _tag: "live", updatedAt: FIXTURE_NOW - 2 * 60_000 }
const delayed: StatusPageFreshness = { _tag: "delayed", updatedAt: Date.UTC(2026, 9, 28, 11, 0) }

const update = (
	id: string,
	at: number,
	body: string,
	status: "investigating" | "resolved" = "investigating",
) => ({
	id,
	status,
	body,
	at,
	source: "dashboard" as const,
	overlayEntryId: null,
})

const hostileSnapshot = makeSnapshot({
	page: {
		name: HOSTILE,
		slug: "acme",
		description: HOSTILE,
		websiteUrl: "javascript:alert(1)",
		logoUrl: "http://insecure.example/logo.png",
		theme: DEFAULT_STATUS_PAGE_THEME,
		showPoweredBy: false,
		privacyUrl: "javascript:alert(1)",
		termsUrl: null,
		customDomain: null,
	},
	components: [makeComponent(0, { name: HOSTILE, group: HOSTILE, description: HOSTILE })],
	incidents: [
		makeIncident("inc-1", {
			title: HOSTILE,
			updates: [update("u-1", FIXTURE_NOW - 60_000, HOSTILE)],
		}),
	],
})

/** The `<li>` bars of one component, in order. */
const barsOf = (html: string, componentId: string) => {
	const block = between(html, `data-component="${componentId}"`, `data-component="`)
	return Arr.map(
		allMatches(
			block,
			/<li class="d-(\w+)(?: f[\d_]+)?" data-day="([^"]+)" data-state="\w+" title="([^"]*)">/gu,
		),
		(match) => ({ state: match[1], day: match[2], title: match[3] }),
	)
}

const delayedBanner = (html: string): string => captured(html, /<div class="notice" id="delayed"[^>]*>/u, 0)

describe("renderPage", () => {
	it("escapes every piece of customer text and drops unsafe URLs and colours", () => {
		const html = renderPage(hostileSnapshot, live, FIXTURE_NOW)
		expect(html).not.toContain(`<script>alert`)
		// The nonce'd page script and the inert JSON data block; no customer text opens one.
		expect(allMatches(html, /<script/gu)).toHaveLength(2)
		expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;")
		expect(html).not.toContain("javascript:")
		expect(html).not.toContain("insecure.example")
		expect(html).not.toContain("body{display:none")
	})

	it("hides the delayed banner while checks are live and shows it with the last known time when not", () => {
		const snapshot = makeSnapshot()
		expect(delayedBanner(renderPage(snapshot, live, FIXTURE_NOW))).toContain("hidden")

		const html = renderPage(snapshot, delayed, FIXTURE_NOW)
		expect(delayedBanner(html)).not.toContain("hidden")
		expect(html).toContain("Live checks are delayed. Showing the last known state from")
		expect(html).toContain("Oct 28, 2026, 11:00 UTC")
		expect(html).toContain(`data-updated-at="${delayed.updatedAt}"`)
	})

	it("leaves the delayed banner out of a dashboard frame, where the page script would show it once the tab is 5 minutes old", () => {
		const html = renderPage(makeSnapshot(), live, FIXTURE_NOW, { inDashboard: true })
		expect(html).not.toContain('id="delayed"')
	})

	it("draws one bar per day coloured by that day's state, with a dated tooltip and the uptime", () => {
		const snapshot = makeSnapshot({
			components: [
				makeComponent(0, { days: makeDays(FIXTURE_NOW, { 0: "none", 88: "degraded", 89: "down" }) }),
			],
		})
		const bars = barsOf(renderPage(snapshot, live, FIXTURE_NOW), fixtureComponentId(0))
		expect(bars).toHaveLength(90)
		expect(bars[0]?.state).toBe("none")
		expect(bars[1]?.state).toBe("ok")
		expect(bars[88]).toEqual({
			state: "degraded",
			day: "2026-10-27",
			title: "Oct 27, 2026: 72 of 1440 checks failed",
		})
		expect(bars[89]).toEqual({
			state: "down",
			day: "2026-10-28",
			title: "Oct 28, 2026: Down during 30 of 1440 checks",
		})
		// 89 checked days, 276 bad checks of 128160: 87 ok days at 2, 72 failed, 30 down.
		expect(renderPage(snapshot, live, FIXTURE_NOW)).toContain("99.78% uptime")
	})

	it("draws no bars for a component that hides uptime, even with daily counts", () => {
		const snapshot = makeSnapshot({
			components: [
				makeComponent(0, { showUptime: true, days: makeDays() }),
				makeComponent(1, { showUptime: false, days: makeDays() }),
			],
		})
		const html = renderPage(snapshot, live, FIXTURE_NOW)
		expect(barsOf(html, fixtureComponentId(1))).toHaveLength(0)
		expect(barsOf(html, fixtureComponentId(0))).toHaveLength(90)
	})

	it("offers each status under the lifecycle it belongs to", () => {
		const html = renderManagePage(makeSnapshot())
		const group = (label: string) =>
			Arr.map(
				allMatches(
					captured(html, new RegExp(`<optgroup label="${label}"[^>]*>(.*?)</optgroup>`, "u"), 1),
					/value="([a-z_]+)"/gu,
				),
				(match) => match[1],
			)
		expect(group("For incidents")).toEqual(["investigating", "identified", "monitoring", "resolved"])
		expect(group("For maintenance")).toEqual(["scheduled", "in_progress", "completed"])
	})

	it("tags each target and status group with its kind for the form's script to match", () => {
		const html = renderManagePage(
			makeSnapshot({
				incidents: [
					makeIncident("db", { kind: "maintenance", status: "in_progress", title: "DB upgrade" }),
				],
			}),
		)
		expect(html).toContain(`<option value="new" data-kind="incident">New incident</option>`)
		expect(html).toContain(`<option value="db" data-kind="maintenance">Maintenance: DB upgrade</option>`)
		expect(html).toContain(`<optgroup label="For maintenance" data-kind="maintenance">`)
	})

	it("lists active incidents with updates, upcoming maintenance and past incidents in their sections", () => {
		const snapshot = makeSnapshot({
			components: [makeComponent(0, { status: "partial_outage" })],
			incidents: [
				makeIncident("open", {
					title: "Elevated errors",
					updates: [update("u-2", FIXTURE_NOW - 5 * 60_000, "We found the cause")],
				}),
				makeIncident("planned", {
					kind: "maintenance",
					status: "scheduled",
					title: "Database upgrade",
					scheduledStart: FIXTURE_NOW + 86_400_000,
					scheduledEnd: FIXTURE_NOW + 90_000_000,
				}),
				makeIncident("old", {
					title: "Login outage",
					status: "resolved",
					resolvedAt: FIXTURE_NOW - 86_400_000,
				}),
			],
		})
		const html = renderPage(snapshot, live, FIXTURE_NOW)
		const section = (id: string) => between(html, `id="h-${id}"`, "</section>")
		expect(html).toContain("We're experiencing a partial outage")
		expect(section("active")).toContain("Elevated errors")
		expect(section("active")).toContain("We found the cause")
		expect(section("upcoming")).toContain("Database upgrade")
		expect(section("past")).toContain("Login outage")
		expect(section("past")).not.toContain("Elevated errors")
		expect(html).toContain("Updated 2 min ago")
	})

	it("dates a past incident from when it started to when it ended, with how long it lasted", () => {
		const startedAt = Date.UTC(2026, 9, 27, 14, 5)
		const snapshot = makeSnapshot({
			incidents: [
				makeIncident("old", {
					title: "Login outage",
					status: "resolved",
					startedAt,
					resolvedAt: startedAt + 75 * 60_000,
				}),
			],
		})
		const past = between(renderPage(snapshot, live, FIXTURE_NOW), `id="h-past"`, "</section>")
		expect(past).toContain(
			`<time datetime="2026-10-27T14:05:00.000Z">Oct 27, 2026, 14:05 UTC</time> to <time datetime="2026-10-27T15:20:00.000Z">Oct 27, 2026, 15:20 UTC</time> (1 h 15 min)`,
		)
	})
})

/** The rendered body of the one update on a page whose incident says `body`. */
const bodyOf = (body: string): string => {
	const snapshot = makeSnapshot({
		incidents: [makeIncident("inc", { updates: [update("u-1", FIXTURE_NOW - 60_000, body)] })],
	})
	return between(renderPage(snapshot, live, FIXTURE_NOW), `<div class="body">`, "</div>")
}

describe("incident update text", () => {
	it("links bare URLs without the sentence punctuation after them", () => {
		expect(bodyOf("Follow https://example.com/status?a=1&b=2.")).toBe(
			`<p>Follow <a href="https://example.com/status?a=1&amp;b=2" rel="noopener nofollow ugc">https://example.com/status?a=1&amp;b=2</a>.</p>`,
		)
	})

	it("renders bold, italic, code and named links", () => {
		expect(bodyOf("**Fixed** in *one* region, see [the report](https://example.com/r) and `api-2`")).toBe(
			`<p><strong>Fixed</strong> in <em>one</em> region, see <a href="https://example.com/r" rel="noopener nofollow ugc">the report</a> and <code>api-2</code></p>`,
		)
	})

	it("turns dash and numbered lines into lists and blank lines into paragraphs", () => {
		expect(bodyOf("Affected:\n- API\n- Dashboard\n\nNext:\n1. Restart\n2) Verify\nline two")).toBe(
			"<p>Affected:</p><ul><li>API</li><li>Dashboard</li></ul><p>Next:</p><ol><li>Restart</li><li>Verify</li></ol><p>line two</p>",
		)
		expect(bodyOf("one\ntwo")).toBe("<p>one<br>two</p>")
	})

	it("keeps an indented line under a list item as part of that item", () => {
		expect(bodyOf("- API errors\n  affecting 10% of requests\n- Dashboard\nBack to normal")).toBe(
			"<ul><li>API errors affecting 10% of requests</li><li>Dashboard</li></ul><p>Back to normal</p>",
		)
	})

	it("leaves arithmetic and stray asterisks as text", () => {
		expect(bodyOf("2 * 3 * 4 and a*b*c")).toBe("<p>2 * 3 * 4 and a*b*c</p>")
	})

	it("keeps a link with an unsafe target, and any markup, as escaped text", () => {
		const body = bodyOf(`[click](javascript:alert(1)) <img src=x onerror=alert(1)> **<b>bold</b>**`)
		expect(body).not.toContain("<a ")
		expect(body).not.toContain("<img")
		expect(body).toContain("&lt;img src=x onerror=alert(1)&gt;")
		expect(body).toContain("<strong>&lt;b&gt;bold&lt;/b&gt;</strong>")
	})

	it("cannot break out of the href or the link text with a quote", () => {
		expect(bodyOf(`[x](https://example.com/"onmouseover="alert(1))`)).toBe(
			`<p><a href="https://example.com/%22onmouseover=%22alert(1" rel="noopener nofollow ugc">x</a>)</p>`,
		)
		expect(bodyOf(`[a"b](https://example.com/'x?a=1&b=2)`)).toBe(
			`<p><a href="https://example.com/&#39;x?a=1&amp;b=2" rel="noopener nofollow ugc">a&quot;b</a></p>`,
		)
	})
})

describe("bar states", () => {
	const day = (index: number) => Date.UTC(2026, 9, 28) - (89 - index) * DAY_MS
	const quiet = { checks: 1431, failures: 3, downChecks: 0 }
	const snapshot = makeSnapshot({
		components: [
			makeComponent(0, {
				days: Arr.map(makeDays(FIXTURE_NOW), (bar, index) =>
					index === 80
						? { ...bar, ...quiet }
						: index === 81
							? { ...bar, checks: 1424, failures: 9, downChecks: 1 }
							: bar,
				),
			}),
			makeComponent(1),
		],
		incidentHistory: [
			{
				id: "api-errors",
				title: "Elevated API errors",
				kind: "incident",
				impact: "major",
				startedAt: day(85) + 3_600_000,
				resolvedAt: day(85) + 7_200_000,
				componentIds: [fixtureComponentId(0)],
			},
			{
				id: "db",
				title: "Database upgrade",
				kind: "maintenance",
				impact: "none",
				startedAt: day(87) + 3_600_000,
				resolvedAt: day(87) + 5_400_000,
				componentIds: [fixtureComponentId(0)],
			},
		],
	})
	const html = renderPage(snapshot, live, FIXTURE_NOW)
	const api = barsOf(html, fixtureComponentId(0))

	it("keeps a day with a few scattered failed checks operational, and says how many failed", () => {
		expect(api[80]).toEqual({
			state: "ok",
			day: "2026-10-19",
			title: "Oct 19, 2026: 3 of 1431 checks failed",
		})
	})

	it("marks a day with a minute of downtime degraded, not an outage", () => {
		expect(api[81]).toEqual({
			state: "degraded",
			day: "2026-10-20",
			title: "Oct 20, 2026: Down during 1 of 1424 checks",
		})
	})

	it("colours the days an incident or maintenance touched on the components it names, and only those", () => {
		expect(api[85]).toEqual({
			state: "down",
			day: "2026-10-24",
			title: "Oct 24, 2026: 2 of 1440 checks failed \u00b7 Incident: Elevated API errors",
		})
		expect(api[87]?.state).toBe("maintenance")
		expect(api[87]?.title).toBe(
			"Oct 26, 2026: 2 of 1440 checks failed \u00b7 Maintenance: Database upgrade",
		)
		expect(Arr.map(barsOf(html, fixtureComponentId(1)), (bar) => bar.state)).toEqual(
			Arr.replicate("ok", 90),
		)
	})

	it("hands the script the same states and marks the server drew, so paging redraws them alike", () => {
		const data = pageDataOf(html)
		const stateOf = Rec.fromEntries(
			Arr.map(Rec.toEntries(DAY_STATE_LETTER), ([state, letter]) => [letter, state] as const),
		)
		const letters = Arr.takeRight(Str.split("")(data.states[fixtureComponentId(0)] ?? ""), 90)
		expect(Arr.map(letters, (letter) => stateOf[letter])).toEqual(Arr.map(api, (bar) => bar.state))
		const marks = data.marks[fixtureComponentId(0)] ?? {}
		expect(Rec.map(marks, (index) => data.entries[index]?.title)).toEqual({
			[String(data.len - 90 + 85)]: "Elevated API errors",
			[String(data.len - 90 + 87)]: "Database upgrade",
		})
	})
})

describe("bar legend", () => {
	it("explains the bar colours under the bars, and only when some component draws them", () => {
		const withBars = renderPage(makeSnapshot({ components: [makeComponent(0)] }), live, FIXTURE_NOW)
		expect(
			Arr.map(
				allMatches(between(withBars, `<ul class="legend"`, "</ul>"), /<\/span>([^<]+)</gu),
				(m) => m[1],
			),
		).toEqual(["Operational", "Maintenance", "Degraded", "Outage", "No data"])
		const without = renderPage(
			makeSnapshot({ components: [makeComponent(0, { showUptime: false })] }),
			live,
			FIXTURE_NOW,
		)
		expect(without).not.toContain(`class="legend"`)
	})
})

const DAY_MS = 86_400_000

const PageData = Schema.Struct({
	end: Schema.String,
	len: Schema.Number,
	windows: Schema.Number,
	bars: Schema.Record(
		Schema.String,
		Schema.Array(
			Schema.Union([Schema.Literal(0), Schema.Tuple([Schema.Number, Schema.Number, Schema.Number])]),
		),
	),
	states: Schema.Record(Schema.String, Schema.String),
	marks: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number)),
	today: Schema.String,
	entries: Schema.Array(
		Schema.Struct({
			title: Schema.String,
			tone: Schema.String,
			meta: Schema.String,
			href: Schema.NullOr(Schema.String),
		}),
	),
	days: Schema.Record(
		Schema.String,
		Schema.Tuple([Schema.String, Schema.Array(Schema.Number), Schema.String]),
	),
})

/** The JSON the page script pages through, read back the way the browser would. */
const pageDataOf = (html: string) =>
	Schema.decodeSync(Schema.fromJsonString(PageData))(
		captured(html, /<script type="application\/json" id="sp-data">([\s\S]*?)<\/script>/u, 1),
	)

const heroOf = (html: string): string => between(html, `aria-labelledby="h-hero">`, "</section>")
const footerOf = (html: string): string => between(html, "<footer>", "</footer>")
const rowOf = (html: string, componentId: string): string =>
	between(html, `data-component="${componentId}"`, `<ol`)

describe("renderPage layout", () => {
	const sentences: ReadonlyArray<[StatusPageComponentStatus, string]> = [
		["operational", "We're fully operational"],
		["degraded", "We're experiencing degraded performance"],
		["partial_outage", "We're experiencing a partial outage"],
		["major_outage", "We're experiencing a major outage"],
		["maintenance", "Scheduled maintenance in progress"],
	]
	it.each(sentences)("heads the page with the sentence for %s", (status, sentence) => {
		const html = renderPage(
			makeSnapshot({ components: [makeComponent(0), makeComponent(1, { status })] }),
			live,
			FIXTURE_NOW,
		)
		expect(html).toContain(`<h1 id="h-hero">${sentence}</h1>`)
	})

	it("says all is clear under the banner, or links each active incident", () => {
		const clear = heroOf(renderPage(makeSnapshot(), live, FIXTURE_NOW))
		expect(clear).toContain("We're not aware of any issues affecting our systems.")

		const html = renderPage(
			makeSnapshot({
				incidents: [
					makeIncident("open", { title: "Elevated errors" }),
					makeIncident("old", {
						title: "Gone",
						status: "resolved",
						resolvedAt: FIXTURE_NOW - DAY_MS,
					}),
				],
			}),
			live,
			FIXTURE_NOW,
		)
		const hero = heroOf(html)
		expect(hero).not.toContain("not aware of any issues")
		expect(hero).toContain(`<a href="#incident-open">Elevated errors</a>`)
		expect(hero).not.toContain("Gone")
		expect(html).toContain(`id="incident-open"`)
	})

	it("names the affected components when the banner is not operational and no incident is posted", () => {
		const hero = heroOf(
			renderPage(
				makeSnapshot({
					components: [
						makeComponent(0, { name: "API", status: "major_outage" }),
						makeComponent(1, { name: "Dashboard" }),
					],
				}),
				live,
				FIXTURE_NOW,
			),
		)
		expect(hero).not.toContain("not aware of any issues")
		expect(hero).toContain("Affected: API (Major outage)")
		expect(hero).not.toContain("Dashboard")
	})

	it("puts the uptime of the visible 90 days on the component row, with the status for screen readers", () => {
		// A year of bars: an outage 200 days ago sits outside the latest window and does not count.
		const days = makeDays(FIXTURE_NOW, { 164: "down" }, 365)
		const snapshot = makeSnapshot({
			components: [makeComponent(0, { name: "API", status: "degraded", days })],
		})
		const html = renderPage(snapshot, live, FIXTURE_NOW)
		const row = rowOf(html, fixtureComponentId(0))
		expect(row).toContain("99.86% uptime")
		expect(row).toContain(`title="Degraded performance"`)
		expect(row).toContain(`<span class="sr">: Degraded performance</span>`)
		expect(html).toContain(`<span id="window-label" aria-live="polite">Jul 2026 - Oct 2026</span>`)

		const recent = makeDays(FIXTURE_NOW, { 300: "down" }, 365)
		const outage = renderPage(
			makeSnapshot({ components: [makeComponent(0, { days: recent })] }),
			live,
			FIXTURE_NOW,
		)
		// 208 bad checks in 90 days of 1440: 89 ok days at 2, 30 down.
		expect(rowOf(outage, fixtureComponentId(0))).toContain("99.83% uptime")
	})

	it("renders only the latest window without script, with the arrows hidden until the script shows them", () => {
		const snapshot = makeSnapshot({
			components: [makeComponent(0, { days: makeDays(FIXTURE_NOW, {}, 365) })],
		})
		const html = renderPage(snapshot, live, FIXTURE_NOW)
		const bars = barsOf(html, fixtureComponentId(0))
		expect(bars).toHaveLength(90)
		expect(bars[0]?.day).toBe("2026-07-31")
		expect(bars.at(-1)?.day).toBe("2026-10-28")
		const arrows = Arr.map(
			allMatches(html, /<button type="button" data-nav="[a-z]+"[^>]*>/gu),
			(found) => found[0],
		)
		expect(arrows).toHaveLength(4)
		expect(Arr.every(arrows, (arrow) => Str.includes(" hidden")(arrow))).toBe(true)
		const data = pageDataOf(html)
		expect(data.windows).toBe(5)
		expect(data.len).toBe(365)
		expect(data.end).toBe("2026-10-28")
		expect(data.bars[fixtureComponentId(0)]).toHaveLength(365)
	})

	it("names the status of a component that hides uptime, without bars or a percentage", () => {
		const html = renderPage(makeSnapshot(), live, FIXTURE_NOW)
		const docs = between(html, `data-component="${fixtureComponentId(2)}"`, "</div></div>")
		expect(docs).toContain("Docs")
		expect(docs).toContain(": Operational")
		expect(docs).not.toContain("uptime")
		expect(docs).not.toContain("<ol")
	})

	it("keeps grouped components under their group, in order", () => {
		const html = renderPage(
			makeSnapshot({
				components: [
					makeComponent(0, { name: "API", group: "Platform" }),
					makeComponent(1, { name: "Docs", group: null }),
					makeComponent(2, { name: "Dashboard", group: "Platform", status: "partial_outage" }),
				],
			}),
			live,
			FIXTURE_NOW,
		)
		const groups = Arr.map(Str.split(`<div class="group">`)(html).slice(1), (group) =>
			Arr.map(
				allMatches(group, /<span>([^<]+)<\/span><span class="sr">: ([^<]+)</gu),
				(m) => `${m[1]}: ${m[2]}`,
			),
		)
		expect(groups).toEqual([
			["Platform: Partial outage", "API: Operational", "Dashboard: Partial outage"],
			["Docs: Operational"],
		])
	})

	it("marks each day an incident touched, with the worst impact of that day, and today", () => {
		const html = renderPage(
			makeSnapshot({
				incidentHistory: [
					{
						id: "long",
						title: "Login outage",
						kind: "incident",
						impact: "critical",
						startedAt: Date.UTC(2026, 9, 9, 22),
						resolvedAt: Date.UTC(2026, 9, 11, 1),
					},
					{
						id: "small",
						title: "Slow search",
						kind: "incident",
						impact: "minor",
						startedAt: Date.UTC(2026, 9, 12, 9),
						resolvedAt: Date.UTC(2026, 9, 12, 10),
					},
					{
						id: "db",
						title: "Database upgrade",
						kind: "maintenance",
						impact: "none",
						startedAt: Date.UTC(2026, 9, 10, 2),
						resolvedAt: Date.UTC(2026, 9, 10, 3),
					},
				],
			}),
			live,
			FIXTURE_NOW,
		)
		const data = pageDataOf(html)
		const tones = Rec.fromEntries(Arr.map(Rec.toEntries(data.days), ([day, mark]) => [day, mark[0]]))
		expect(tones).toEqual({
			"2026-10-09": "major_outage",
			"2026-10-10": "major_outage",
			"2026-10-11": "major_outage",
			"2026-10-12": "degraded",
		})
		expect(data.days["2026-10-10"]?.[2]).toBe("Oct 10, 2026: 1 incident, 1 maintenance")
		expect(Arr.map(data.entries, (entry) => [entry.title, entry.meta, entry.href])).toEqual([
			["Slow search", "Minor · Resolved", null],
			["Database upgrade", "Maintenance · Completed", null],
			["Login outage", "Critical · Resolved", null],
		])
		// The current month is drawn on the server: marked days are buttons, today is flagged.
		expect(html).toContain(`aria-label="Oct 11, 2026: 1 incident"`)
		expect(html).toMatch(/<button type="button" class="[^"]*" data-day="2026-10-09"/u)
		expect(html).not.toContain(`data-day="2026-10-13" aria-label`)
		expect(html).toMatch(/<span class="day today" aria-current="date">28<\/span>/u)
		expect(html).toContain(`<span id="month-label" aria-live="polite">Oct 2026</span>`)
	})

	it("links a calendar entry to the incident when the page still lists it", () => {
		const html = renderPage(
			makeSnapshot({
				incidents: [makeIncident("open", { title: "Elevated errors", impact: "major" })],
				incidentHistory: [],
			}),
			live,
			FIXTURE_NOW,
		)
		expect(pageDataOf(html).entries).toEqual([
			{
				title: "Elevated errors",
				tone: "partial_outage",
				meta: "Major · Investigating",
				href: "#incident-open",
			},
		])
	})

	it("keeps a title that closes the script element inside the embedded data", () => {
		const title = `</script><script>alert(1)</script><!--`
		const html = renderPage(
			makeSnapshot({
				incidentHistory: [
					{
						id: "x",
						title,
						kind: "incident",
						impact: "major",
						startedAt: FIXTURE_NOW - DAY_MS,
						resolvedAt: FIXTURE_NOW - DAY_MS + 60_000,
					},
				],
			}),
			live,
			FIXTURE_NOW,
		)
		expect(html).not.toContain("<script>alert(1)")
		expect(allMatches(html, /<script/gu)).toHaveLength(2)
		expect(pageDataOf(html).entries[0]?.title).toBe(title)
	})

	it("credits Maple with its mark, and drops both when the page hides the credit", () => {
		const page = makeSnapshot().page
		const footer = (showPoweredBy: boolean) =>
			footerOf(renderPage(makeSnapshot({ page: { ...page, showPoweredBy } }), live, FIXTURE_NOW))
		expect(footer(true)).toMatch(
			/Powered by <a href="https:\/\/maple.dev" rel="noopener"><svg class="maple-mark"[^>]*aria-hidden="true">/u,
		)
		expect(footer(false)).not.toContain("maple-mark")
		expect(footer(false)).not.toContain("Powered by")
	})

	it("shows the privacy and terms links only when set, and only over https", () => {
		const page = makeSnapshot().page
		const footer = (privacyUrl: string | null, termsUrl: string | null) =>
			footerOf(renderPage(makeSnapshot({ page: { ...page, privacyUrl, termsUrl } }), live, FIXTURE_NOW))
		const none = footer(null, null)
		expect(none).not.toContain("Privacy policy")
		expect(none).not.toContain("Terms of service")
		expect(none).toContain("Atom feed")
		expect(none).toContain("Powered by")

		const both = footer("https://acme.example/privacy", "https://acme.example/terms")
		expect(both).toContain(`<a href="https://acme.example/privacy" rel="noopener">Privacy policy</a>`)
		expect(both).toContain(`<a href="https://acme.example/terms" rel="noopener">Terms of service</a>`)
		expect(footer("http://acme.example/privacy", null)).not.toContain("Privacy policy")
	})
})

describe("renderStatusJson", () => {
	const cases: ReadonlyArray<[StatusPageComponentStatus, string]> = [
		["operational", "none"],
		["degraded", "minor"],
		["partial_outage", "major"],
		["major_outage", "critical"],
		["maintenance", "maintenance"],
	]
	it.each(cases)("maps a worst component of %s to indicator %s", (status, indicator) => {
		const snapshot = makeSnapshot({ components: [makeComponent(0), makeComponent(1, { status })] })
		expect(renderStatusJson(snapshot, live, "https://status.acme.com").status.indicator).toBe(indicator)
	})

	it("lists only unresolved incidents and reports a delayed page", () => {
		const snapshot = makeSnapshot({
			incidents: [
				makeIncident("open"),
				makeIncident("done", { status: "resolved", resolvedAt: FIXTURE_NOW }),
			],
		})
		const json = renderStatusJson(snapshot, delayed, "https://status.acme.com")
		expect(Arr.map(json.incidents, (incident) => incident.id)).toEqual(["open"])
		expect(json.incidents[0]?.started_at).toBe(
			DateTime.formatIso(DateTime.makeUnsafe(snapshot.incidents[0]?.startedAt ?? 0)),
		)
		expect(json.status.delayed).toBe(true)
		expect(json.updated_at).toBe("2026-10-28T11:00:00.000Z")
	})
})

describe("renderBadgeSvg", () => {
	it("says the overall status, and delayed when checks are stale", () => {
		const outage = makeSnapshot({ components: [makeComponent(0, { status: "major_outage" })] })
		expect(renderBadgeSvg(outage, live)).toContain(">major outage</text>")
		expect(renderBadgeSvg(outage, delayed)).toContain(">delayed</text>")
		expect(renderBadgeSvg(hostileSnapshot, live)).not.toContain("<script>")
	})
})

describe("renderAtomFeed", () => {
	it("has one entry per update, newest first, with escaped text", () => {
		const snapshot = makeSnapshot({
			incidents: [
				makeIncident("a", {
					title: "Errors & timeouts",
					updates: [
						update("a2", FIXTURE_NOW - 60_000, "Fixed <now>", "resolved"),
						update("a1", FIXTURE_NOW - 600_000, "Looking"),
					],
				}),
				makeIncident("b", { updates: [update("b1", FIXTURE_NOW - 300_000, "Other")] }),
			],
		})
		const xml = renderAtomFeed(snapshot, "https://status.acme.example/")
		const titles = Arr.map(allMatches(xml, /<entry>.*?<title>([^<]*)<\/title>/gu), (match) => match[1])
		expect(titles).toEqual([
			"Errors &amp; timeouts: Resolved",
			"Incident b: Investigating",
			"Errors &amp; timeouts: Investigating",
		])
		expect(xml).toContain('<content type="text">Fixed &lt;now&gt;</content>')
		expect(xml).toContain('href="https://status.acme.example/#incident-a"')
	})
})

describe("renderRssFeed", () => {
	const snapshot = makeSnapshot({
		incidents: [
			makeIncident("a", {
				title: "Errors & timeouts",
				updates: [
					update("a2", FIXTURE_NOW - 60_000, "Fixed <now>", "resolved"),
					update("a1", FIXTURE_NOW - 600_000, "Looking"),
				],
			}),
			makeIncident("b", { updates: [update("b1", FIXTURE_NOW - 300_000, "Other")] }),
		],
	})

	it("has one item per update, newest first, with escaped text and RFC 822 dates", () => {
		const xml = renderRssFeed(snapshot, "https://status.acme.example/")
		const items = Arr.map(
			allMatches(
				xml,
				/<item><title>([^<]*)<\/title>.*?<pubDate>([^<]*)<\/pubDate><guid isPermaLink="false">([^<]*)<\/guid><\/item>/gu,
			),
			(match) => [match[1], match[2], match[3]],
		)
		expect(items).toEqual([
			[
				"Errors &amp; timeouts: Resolved",
				"Wed, 28 Oct 2026 11:59:00 GMT",
				`urn:maple:status:${snapshot.pageId}:a:a2`,
			],
			[
				"Incident b: Investigating",
				"Wed, 28 Oct 2026 11:55:00 GMT",
				`urn:maple:status:${snapshot.pageId}:b:b1`,
			],
			[
				"Errors &amp; timeouts: Investigating",
				"Wed, 28 Oct 2026 11:50:00 GMT",
				`urn:maple:status:${snapshot.pageId}:a:a1`,
			],
		])
		expect(xml).toContain("<description>Fixed &amp;lt;now&amp;gt;</description>")
		expect(xml).toContain("<link>https://status.acme.example/#incident-a</link>")
		expect(xml).toContain('<atom:link href="https://status.acme.example/feed.rss" rel="self"')
	})

	it("is advertised next to the Atom feed in the page head", () => {
		const head = between(
			renderPage(snapshot, live, FIXTURE_NOW, { basePath: "/s/acme" }),
			"<head>",
			"</head>",
		)
		expect(head).toContain('type="application/rss+xml" title="Acme status" href="/s/acme/feed.rss"')
	})
})

describe("renderManagePage", () => {
	it("offers the active incidents and every component, and escapes the message", () => {
		const snapshot = makeSnapshot({
			incidents: [
				makeIncident("open", { title: "Elevated errors" }),
				makeIncident("old", { title: "Gone", status: "resolved", resolvedAt: FIXTURE_NOW }),
			],
		})
		const html = renderManagePage(snapshot, { tone: "error", text: HOSTILE })
		const incidentOptions = Arr.map(
			allMatches(between(html, `name="incidentId"`, "</select>"), /<option value="([^"]+)"[^>]*>/gu),
			(match) => match[1],
		)
		expect(incidentOptions).toEqual(["new", "open"])
		const checkboxes = Arr.map(
			allMatches(html, /name="componentIds" value="([^"]+)"/gu),
			(match) => match[1],
		)
		expect(checkboxes).toEqual([fixtureComponentId(0), fixtureComponentId(1), fixtureComponentId(2)])
		expect(html).not.toContain("<script>alert")
		expect(html).toContain("&lt;script&gt;")
	})

	it("selects No change for status and impact, so a follow-up keeps the incident's values", () => {
		const html = renderManagePage(makeSnapshot({ incidents: [makeIncident("open")] }))
		const selected = (name: string) =>
			Arr.map(
				allMatches(
					between(html, `name="${name}"`, "</select>"),
					/<option value="([^"]*)" selected>/gu,
				),
				(match) => match[1],
			)
		expect(selected("status")).toEqual([""])
		expect(selected("impact")).toEqual([""])
	})
})

/** A snapshot carrying `theme` as-is, skipping decode the way a corrupted edge copy could. */
const themed = (theme: StatusPageTheme): StatusPageSnapshot => {
	const snapshot = makeSnapshot()
	return { ...snapshot, page: { ...snapshot.page, theme } }
}

const styleOf = (html: string): string => captured(html, /<style[^>]*>([\s\S]*?)<\/style>/u, 1)

describe("page theme", () => {
	it("follows the visitor's scheme in auto, with both token sets", () => {
		const css = styleOf(renderPage(themed(DEFAULT_STATUS_PAGE_THEME), live, FIXTURE_NOW))
		expect(css).toContain("color-scheme:light dark")
		expect(css).toContain("@media (prefers-color-scheme:dark)")
	})

	it("forces dark with one token set, its background and no media query", () => {
		const css = styleOf(
			renderPage(
				themed({ ...DEFAULT_STATUS_PAGE_THEME, appearance: "dark", background: "#101820" }),
				live,
				FIXTURE_NOW,
			),
		)
		expect(css).toContain("color-scheme:dark;")
		expect(css).not.toContain("prefers-color-scheme")
		expect(css).toContain("--bg:#101820")
		expect(allMatches(css, /--bg:/gu)).toHaveLength(1)
	})

	it("ignores the colour overrides in auto but keeps the accent", () => {
		const css = styleOf(
			renderPage(
				themed({
					...DEFAULT_STATUS_PAGE_THEME,
					accent: "#1D4ED8",
					background: "#101820",
					text: "#fedcba",
				}),
				live,
				FIXTURE_NOW,
			),
		)
		expect(css).not.toContain("#101820")
		expect(css).not.toContain("#fedcba")
		// Readable on the light background only, so one mode carries it.
		expect(allMatches(css, /--link:#1d4ed8/gu)).toHaveLength(1)
	})

	it("applies the radius and the font stack", () => {
		const css = styleOf(
			renderPage(
				themed({ ...DEFAULT_STATUS_PAGE_THEME, preset: "paper", radius: "lg", font: "serif" }),
				live,
				FIXTURE_NOW,
			),
		)
		expect(css).toContain("--radius:14px")
		expect(css).toMatch(/--font:ui-serif,Georgia/u)
		expect(css).toContain("font:15px/1.5 var(--font)")
		expect(css).toMatch(/\.card\{[^}]*border-radius:var\(--radius\)/u)
		const square = styleOf(
			renderPage(themed({ ...DEFAULT_STATUS_PAGE_THEME, radius: "none" }), live, FIXTURE_NOW),
		)
		expect(square).toContain("--radius:0px")
	})

	it("drops a hostile value in any theme field instead of letting it reach CSS", () => {
		const hostile = "red;}html{opacity:0}"
		const theme = {
			preset: hostile,
			appearance: "dark",
			accent: hostile,
			background: hostile,
			text: hostile,
			card: `#fff</style><script>alert(1)</script>`,
			border: hostile,
			radius: hostile,
			font: hostile,
		}
		// Typed loosely on purpose: the renderer must cope with what the schema would refuse.
		const snapshot: StatusPageSnapshot = JSON.parse(
			JSON.stringify({ ...makeSnapshot(), page: { ...makeSnapshot().page, theme } }),
		)
		const html = renderPage(snapshot, live, FIXTURE_NOW)
		const css = styleOf(html)
		expect(html).not.toContain("opacity:0")
		expect(html).not.toContain("alert(1)")
		expect(css).toContain("--bg:#000000")
		expect(css).toContain("--radius:8px")
		expect(css).toMatch(/--font:ui-sans-serif/u)
		expect(styleOf(html)).toContain(":root{--shadow:0px 1px 2px 0px rgba(0,0,0,0.18)}")
	})

	it("ships only the page's own preset shadow", () => {
		const css = (preset: "default" | "maple") =>
			styleOf(renderPage(themed({ ...DEFAULT_STATUS_PAGE_THEME, preset }), live, FIXTURE_NOW))
		expect(css("default")).toContain(":root{--shadow:0px 1px 2px 0px rgba(0,0,0,0.18)}")
		expect(css("maple")).toContain(":root{--shadow:none}")
		expect(css("maple")).not.toContain("rgba(0,0,0,0.18)")
	})

	it("shows a monogram in the brand colour when the page has no logo", () => {
		const html = renderPage(
			themed({ ...DEFAULT_STATUS_PAGE_THEME, preset: "midnight" }),
			live,
			FIXTURE_NOW,
		)
		expect(html).toMatch(/<span class="mono-mark" aria-hidden="true">[A-Z]<\/span>/u)
		expect(styleOf(html)).toContain("--primary:#6e56cf")
	})
})

describe("editor preview render", () => {
	const snapshot = makeSnapshot({
		incidents: [makeIncident("inc-1", { componentIds: [fixtureComponentId(0)] })],
	})

	it("tags components and incidents with their ids only when the preview flag is set", () => {
		const html = renderPage(snapshot, live, FIXTURE_NOW, { preview: true })
		expect(html).toContain(`data-component-id="${fixtureComponentId(0)}"`)
		expect(html).toContain(`data-incident-id="inc-1"`)
		const publicHtml = renderPage(snapshot, live, FIXTURE_NOW)
		expect(publicHtml).not.toMatch(/data-(component|incident|group|field)-id=/u)
	})

	it("tags the header, footer and group names with the setting each one shows", () => {
		const page = makeSnapshot({
			page: {
				...snapshot.page,
				supportUrl: "https://acme.example/support",
				privacyUrl: "https://acme.example/privacy",
				termsUrl: "https://acme.example/terms",
			},
		})
		const html = renderPage(page, live, FIXTURE_NOW, { preview: true })
		expect(captured(html, /<a class="brand"[^>]*data-field-id="([^"]+)"/u, 1)).toBe("name")
		expect(captured(html, /data-field-id="([^"]+)">Visit website/u, 1)).toBe("websiteUrl")
		expect(captured(html, /data-field-id="([^"]+)">Contact support/u, 1)).toBe("supportUrl")
		expect(captured(html, /data-field-id="([^"]+)">Privacy policy/u, 1)).toBe("privacyUrl")
		expect(captured(html, /data-field-id="([^"]+)">Terms of service/u, 1)).toBe("termsUrl")
		expect(captured(html, /<p class="powered" data-field-id="([^"]+)"/u, 1)).toBe("showPoweredBy")
		expect(captured(html, /<div class="group-head" data-group-id="([^"]+)"/u, 1)).toBe(
			fixtureComponentId(0),
		)
	})

	it("names the logo the page draws: the dark one on a dark page with both", () => {
		const withLogos = (appearance: "light" | "dark") =>
			renderPage(
				makeSnapshot({
					page: {
						...snapshot.page,
						logoUrl: "https://acme.example/logo.png",
						logoDarkUrl: "https://acme.example/logo-dark.png",
						theme: { ...snapshot.page.theme, appearance },
					},
				}),
				live,
				FIXTURE_NOW,
				{ preview: true },
			)
		const brandField = (html: string) =>
			captured(html, /<a class="brand"[^>]*data-field-id="([^"]+)"/u, 1)
		expect(brandField(withLogos("light"))).toBe("logoUrl")
		expect(brandField(withLogos("dark"))).toBe("logoDarkUrl")
	})

	it("adds nothing else: without the ids the preview is the public page", () => {
		const preview = renderPage(snapshot, live, FIXTURE_NOW, { preview: true })
		expect(Str.replaceAll(/ data-(component|incident|group|field)-id="[^"]*"/gu, "")(preview)).toBe(
			renderPage(snapshot, live, FIXTURE_NOW),
		)
	})
})

describe("previewSnapshot", () => {
	const base = makeSnapshot()
	const withoutDays = (index: number) => {
		const picked = base.components[index]
		assert.isDefined(picked)
		const { days: _days, ...component } = picked
		return component
	}

	it("derives statuses from monitors, overrides and active incidents, with empty bars", () => {
		const incident = makeIncident("inc-1", { componentIds: [fixtureComponentId(1)], impact: "major" })
		const snapshot = previewSnapshot({
			pageId: base.pageId,
			page: { ...base.page, theme: { ...DEFAULT_STATUS_PAGE_THEME, accent: "#123abc" } },
			components: [
				{ ...withoutDays(0), monitorStatus: "down", manualStatus: null },
				{ ...withoutDays(1), monitorStatus: "up", manualStatus: null },
				{ ...withoutDays(2), monitorStatus: null, manualStatus: "degraded" },
			],
			incidents: makeSnapshot({ incidents: [incident] }).incidents,
			nowMs: FIXTURE_NOW,
		})
		expect(Arr.map(snapshot.components, (c) => c.status)).toEqual([
			"major_outage",
			"partial_outage",
			"degraded",
		])
		expect(snapshot.components[1]?.baseStatus).toBe("operational")
		expect(Arr.map(snapshot.components, (c) => c.days.length)).toEqual([90, 90, 0])
		expect(Arr.map(snapshot.incidentHistory, (entry) => entry.id)).toEqual(["inc-1"])
		const [first] = snapshot.components
		assert.isDefined(first)
		expect(Arr.every(first.days, (day) => day.checks === 0)).toBe(true)
		const html = renderPage(snapshot, { _tag: "live", updatedAt: FIXTURE_NOW }, FIXTURE_NOW)
		expect(html).toContain("--link:#123abc")
		expect(rowOf(html, first.id)).toContain(`<span class="uptime">No data</span>`)
	})
})

describe("previewSnapshot with history", () => {
	it("shows the days it is given for a monitored component", () => {
		const base = makeSnapshot()
		const [component] = base.components
		assert.isDefined(component)
		const days = component.days
		const snapshot = previewSnapshot({
			pageId: base.pageId,
			page: base.page,
			components: [{ ...component, monitorStatus: "up", manualStatus: null, days }],
			incidents: [],
			nowMs: FIXTURE_NOW,
		})
		expect(snapshot.components[0]?.days).toEqual(days)
		expect(renderPage(snapshot, live, FIXTURE_NOW)).toContain("99.86% uptime")
	})
})

describe("branding", () => {
	const page = makeSnapshot().page
	const headerOf = (html: string): string => between(html, `<header class="top">`, "</header>")
	const withPage = (fields: Partial<StatusPageSnapshot["page"]>) =>
		renderPage(makeSnapshot({ page: { ...page, ...fields } }), live, FIXTURE_NOW)
	const LIGHT = "https://acme.example/logo.svg"
	const DARK = "https://acme.example/logo-dark.svg"

	it("swaps to the dark logo with the visitor's scheme on an auto page", () => {
		const header = headerOf(withPage({ logoUrl: LIGHT, logoDarkUrl: DARK }))
		expect(header).toContain(
			`<picture><source srcset="${DARK}" media="(prefers-color-scheme: dark)"><img src="${LIGHT}" alt="Acme"></picture>`,
		)
	})

	it("shows the one logo a forced mode needs, and either logo alone in every mode", () => {
		const forced = (appearance: "light" | "dark") =>
			headerOf(
				withPage({
					logoUrl: LIGHT,
					logoDarkUrl: DARK,
					theme: { ...DEFAULT_STATUS_PAGE_THEME, appearance },
				}),
			)
		expect(forced("dark")).toContain(`<img src="${DARK}"`)
		expect(forced("dark")).not.toContain(LIGHT)
		expect(forced("light")).toContain(`<img src="${LIGHT}"`)
		expect(forced("light")).not.toContain(DARK)
		const darkOnly = headerOf(withPage({ logoDarkUrl: DARK }))
		expect(darkOnly).toContain(`<img src="${DARK}" alt="Acme">`)
		expect(darkOnly).not.toContain("mono-mark")
	})

	it("drops a logo, favicon or support link that is not https", () => {
		const html = withPage({
			logoDarkUrl: "http://acme.example/dark.svg",
			faviconUrl: "javascript:alert(1)",
			supportUrl: "http://acme.example/help",
		})
		expect(headerOf(html)).toContain("mono-mark")
		expect(html).not.toContain(`rel="icon"`)
		expect(html).not.toContain("Contact support")
	})

	it("renders an uploaded logo and favicon, but never a non-image data URL", () => {
		const html = withPage({
			logoUrl: "data:image/png;base64,iVBORw0KGgo=",
			faviconUrl: "data:image/png;base64,iVBORw0KGgo=",
		})
		expect(headerOf(html)).toContain(`<img src="data:image/png;base64,iVBORw0KGgo=" alt="Acme">`)
		expect(html).toContain(`<link rel="icon" href="data:image/png;base64,iVBORw0KGgo=">`)
		const unsafe = withPage({ faviconUrl: "data:text/html;base64,PHNjcmlwdD4=" })
		expect(unsafe).not.toContain(`rel="icon"`)
	})

	it("links the favicon and puts the support link in the header", () => {
		const html = withPage({
			faviconUrl: "https://acme.example/favicon.png",
			supportUrl: "https://acme.example/help",
		})
		expect(html).toContain(`<link rel="icon" href="https://acme.example/favicon.png">`)
		expect(headerOf(html)).toContain(
			`<a class="site" href="https://acme.example/help" rel="noopener">Contact support</a>`,
		)
	})
})

describe("link previews", () => {
	const metaOf = (html: string, key: string): string =>
		captured(html, new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)">`, "u"), 1)

	it("describes the overall status and names the active incidents", () => {
		const html = renderPage(
			makeSnapshot({
				components: [makeComponent(0, { status: "partial_outage" })],
				incidents: [makeIncident("inc-1", { title: "API errors" })],
			}),
			live,
			FIXTURE_NOW,
			{ publicUrl: "https://status.acme.example" },
		)
		expect(metaOf(html, "og:title")).toBe("Acme status")
		expect(metaOf(html, "og:site_name")).toBe("Acme")
		expect(metaOf(html, "og:description")).toBe(
			"We&#39;re experiencing a partial outage. Active incident: API errors.",
		)
		expect(metaOf(html, "twitter:description")).toBe(metaOf(html, "og:description"))
		expect(metaOf(html, "twitter:card")).toBe("summary_large_image")
		expect(metaOf(html, "og:url")).toBe("https://status.acme.example/")
		expect(html).toContain(`<link rel="canonical" href="https://status.acme.example/">`)
		// The page's own description stays the search snippet.
		expect(metaOf(html, "description")).toBe("Status of Acme services")
	})

	it("falls back to the status for the description, and uses the logo as the image", () => {
		const page = makeSnapshot().page
		const html = renderPage(
			makeSnapshot({ page: { ...page, description: null, logoUrl: "https://acme.example/logo.png" } }),
			live,
			FIXTURE_NOW,
		)
		expect(metaOf(html, "description")).toBe("We&#39;re fully operational.")
		expect(metaOf(html, "og:image")).toBe("https://acme.example/logo.png")
		expect(metaOf(html, "twitter:image")).toBe("https://acme.example/logo.png")
		// No public address to point at: a static copy names none.
		expect(html).not.toContain("og:url")
		expect(html).not.toContain(`rel="canonical"`)
	})

	it("escapes customer text in the tags", () => {
		const html = renderPage(
			makeSnapshot({ incidents: [makeIncident("inc-1", { title: `"><script>x</script>` })] }),
			live,
			FIXTURE_NOW,
		)
		expect(metaOf(html, "og:description")).toContain("&quot;&gt;&lt;script&gt;x&lt;/script&gt;")
	})
})

describe("times", () => {
	it("marks every time with its instant, so the script can show it in the visitor's zone", () => {
		const at = Date.UTC(2026, 9, 28, 11, 30)
		const html = renderPage(
			makeSnapshot({
				incidents: [
					makeIncident("inc-1", { startedAt: at, updates: [update("u-1", at, "Looking")] }),
				],
			}),
			live,
			FIXTURE_NOW,
		)
		expect(
			allMatches(html, /<time datetime="2026-10-28T11:30:00.000Z">Oct 28, 2026, 11:30 UTC<\/time>/gu),
		).toHaveLength(2)
	})
})
