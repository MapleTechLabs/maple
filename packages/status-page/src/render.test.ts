import type { StatusPageComponentStatus } from "@maple/primitives"
import {
	DEFAULT_STATUS_PAGE_THEME,
	type StatusPageFreshness,
	type StatusPageSnapshot,
	type StatusPageTheme,
} from "@maple/domain/status-page"
import { DateTime, Number as Num, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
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
	status: "investigating" | "resolved" | "scheduled" = "investigating",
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

it("renderPage", () => {
	{
		// escapes every piece of customer text and drops unsafe URLs and colours
		const html = renderPage(hostileSnapshot, live, FIXTURE_NOW)
		expect.soft(html).not.toContain(`<script>alert`)
		// The nonce'd page script and the inert JSON data block; no customer text opens one.
		expect.soft(allMatches(html, /<script/gu)).toHaveLength(2)
		expect.soft(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;")
		expect.soft(html).not.toContain("javascript:")
		expect.soft(html).not.toContain("insecure.example")
		expect.soft(html).not.toContain("body{display:none")
	}
	{
		// leaves the delayed banner out of a dashboard frame, where the page script would show it once the tab is 5 minutes old
		const html = renderPage(makeSnapshot(), live, FIXTURE_NOW, { inDashboard: true })
		expect.soft(html).not.toContain('id="delayed"')
	}
	{
		// tags each target and status group with its kind for the form's script to match
		const html = renderManagePage(
			makeSnapshot({
				incidents: [
					makeIncident("db", { kind: "maintenance", status: "in_progress", title: "DB upgrade" }),
				],
			}),
		)
		expect.soft(html).toContain(`value="new" data-kind="incident" checked>New incident</label>`)
		expect.soft(html).toContain(`value="db" data-kind="maintenance">Maintenance: DB upgrade</label>`)
		expect
			.soft(html)
			.toContain(`<fieldset class="kind" data-kind="maintenance"><legend>For maintenance</legend>`)
	}
	{
		// lists active incidents with updates, upcoming maintenance and past incidents in their sections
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
		expect.soft(html).toContain("We're experiencing a partial outage")
		expect.soft(section("active")).toContain("Elevated errors")
		expect.soft(section("active")).toContain("We found the cause")
		expect.soft(section("upcoming")).toContain("Database upgrade")
		expect.soft(section("past")).toContain("Login outage")
		expect.soft(section("past")).not.toContain("Elevated errors")
		expect.soft(html).toContain("Updated 2 min ago")
		expect.soft(section("past")).toContain("Past incidents")
	}
	{
		// calls maintenance maintenance: in the headings and in the summary a link preview shows
		const html = renderPage(
			makeSnapshot({
				incidents: [
					makeIncident("db", { kind: "maintenance", status: "in_progress", title: "DB upgrade" }),
					makeIncident("old", {
						title: "Login outage",
						status: "resolved",
						resolvedAt: FIXTURE_NOW,
					}),
					makeIncident("done", {
						kind: "maintenance",
						status: "completed",
						title: "Cache move",
						resolvedAt: FIXTURE_NOW,
					}),
				],
			}),
			live,
			FIXTURE_NOW,
		)
		expect.soft(html).toContain("Active maintenance: DB upgrade")
		expect.soft(html).toContain("Past incidents and maintenance")
		expect.soft(html).not.toContain("Active incident")

		// one incident beside one maintenance is one incident
		const both = renderPage(
			makeSnapshot({
				incidents: [
					makeIncident("api", { title: "API errors" }),
					makeIncident("db", { kind: "maintenance", status: "in_progress", title: "DB upgrade" }),
				],
			}),
			live,
			FIXTURE_NOW,
		)
		expect.soft(both).toContain("Active incident and maintenance: API errors, DB upgrade")
	}
})

/** The rendered body of the one update on a page whose incident says `body`. */
const bodyOf = (body: string): string => {
	const snapshot = makeSnapshot({
		incidents: [makeIncident("inc", { updates: [update("u-1", FIXTURE_NOW - 60_000, body)] })],
	})
	return between(renderPage(snapshot, live, FIXTURE_NOW), `<div class="body">`, "</div>")
}

describe("incident update text", () => {
	it("keeps a link with an unsafe target, and any markup, as escaped text", () => {
		const body = bodyOf(`[click](javascript:alert(1)) <img src=x onerror=alert(1)> **<b>bold</b>**`)
		expect(body).not.toContain("<a ")
		expect(body).not.toContain("<img")
		expect(body).toContain("&lt;img src=x onerror=alert(1)&gt;")
		expect(body).toContain("<strong>&lt;b&gt;bold&lt;/b&gt;</strong>")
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
		expect.soft(api[80]).toEqual({
			state: "ok",
			day: "2026-10-19",
			title: "Oct 19, 2026: 3 of 1431 checks failed",
		})

		// marks a day with a minute of downtime degraded, not an outage
		expect.soft(api[81]).toEqual({
			state: "degraded",
			day: "2026-10-20",
			title: "Oct 20, 2026: Down during 1 of 1424 checks",
		})

		// colours the days an incident or maintenance touched on the components it names, and only those
		expect.soft(api[85]).toEqual({
			state: "down",
			day: "2026-10-24",
			title: "Oct 24, 2026: 2 of 1440 checks failed \u00b7 Incident: Elevated API errors",
		})
		expect.soft(api[87]?.state).toBe("maintenance")
		expect
			.soft(api[87]?.title)
			.toBe("Oct 26, 2026: 2 of 1440 checks failed \u00b7 Maintenance: Database upgrade")
		expect
			.soft(Arr.map(barsOf(html, fixtureComponentId(1)), (bar) => bar.state))
			.toEqual(Arr.replicate("ok", 90))

		// hands the script the same states and marks the server drew, so paging redraws them alike
		const data = pageDataOf(html)
		const stateOf = Rec.fromEntries(
			Arr.map(Rec.toEntries(DAY_STATE_LETTER), ([state, letter]) => [letter, state] as const),
		)
		const letters = Arr.takeRight(Str.split("")(data.states[fixtureComponentId(0)] ?? ""), 90)
		expect.soft(Arr.map(letters, (letter) => stateOf[letter])).toEqual(Arr.map(api, (bar) => bar.state))
		const marks = data.marks[fixtureComponentId(0)] ?? {}
		expect.soft(Rec.map(marks, (index) => data.entries[index]?.title)).toEqual({
			[String(data.len - 90 + 85)]: "Elevated API errors",
			[String(data.len - 90 + 87)]: "Database upgrade",
		})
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
	it("heads the page with the sentence for each status", () => {
		for (const [status, sentence] of sentences) {
			const html = renderPage(
				makeSnapshot({ components: [makeComponent(0), makeComponent(1, { status })] }),
				live,
				FIXTURE_NOW,
			)
			expect.soft(html, String(status)).toContain(`<h1 id="h-hero">${sentence}</h1>`)
		}
	})

	it("names what is affected without promising an update nobody may write", () => {
		const html = renderPage(
			makeSnapshot({ components: [makeComponent(0, { name: "API", status: "major_outage" })] }),
			live,
			FIXTURE_NOW,
		)
		const hero = between(html, 'id="h-hero"', "</section>")
		expect(hero).toContain("API (Major outage)")
		expect(html).not.toContain("post an update")
	})

	it("renders only the latest window without script, with the arrows hidden until the script shows them", () => {
		{
			const snapshot = makeSnapshot({
				components: [makeComponent(0, { days: makeDays(FIXTURE_NOW, {}, 365) })],
			})
			const html = renderPage(snapshot, live, FIXTURE_NOW)
			const bars = barsOf(html, fixtureComponentId(0))
			expect.soft(bars).toHaveLength(90)
			expect.soft(bars[0]?.day).toBe("2026-07-31")
			expect.soft(bars.at(-1)?.day).toBe("2026-10-28")
			const arrows = Arr.map(
				allMatches(html, /<button type="button" data-nav="[a-z]+"[^>]*>/gu),
				(found) => found[0],
			)
			expect.soft(arrows).toHaveLength(4)
			expect.soft(Arr.every(arrows, (arrow) => Str.includes(" hidden")(arrow))).toBe(true)
			const data = pageDataOf(html)
			expect.soft(data.windows).toBe(5)
			expect.soft(data.len).toBe(365)
			expect.soft(data.end).toBe("2026-10-28")
			expect.soft(data.bars[fixtureComponentId(0)]).toHaveLength(365)
		}
		{
			// keeps a title that closes the script element inside the embedded data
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
			expect.soft(html).not.toContain("<script>alert(1)")
			expect.soft(allMatches(html, /<script/gu)).toHaveLength(2)
			expect.soft(pageDataOf(html).entries[0]?.title).toBe(title)
		}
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
	it("maps the worst component to the status indicator", () => {
		for (const [status, indicator] of cases) {
			const snapshot = makeSnapshot({ components: [makeComponent(0), makeComponent(1, { status })] })
			expect
				.soft(
					renderStatusJson(snapshot, live, "https://status.acme.com").status.indicator,
					String(status),
				)
				.toBe(indicator)
		}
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
		expect(xml).toContain('<content type="html">&lt;p&gt;Fixed &amp;lt;now&amp;gt;&lt;/p&gt;</content>')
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
		expect(xml).toContain("<description>&lt;p&gt;Fixed &amp;lt;now&amp;gt;&lt;/p&gt;</description>")
		expect(xml).toContain("<link>https://status.acme.example/#incident-a</link>")
		expect(xml).toContain('<atom:link href="https://status.acme.example/feed.rss" rel="self"')
	})
})

it("a feed says when maintenance is planned, and renders an update's markdown", () => {
	const snapshot = makeSnapshot({
		incidents: [
			makeIncident("m", {
				kind: "maintenance",
				status: "scheduled",
				title: "Database upgrade",
				scheduledStart: Date.UTC(2026, 9, 30, 2, 0),
				scheduledEnd: Date.UTC(2026, 9, 30, 3, 30),
				updates: [update("m1", FIXTURE_NOW, "Writes **pause** briefly", "scheduled")],
			}),
		],
	})
	const body =
		"&lt;p&gt;Scheduled for Oct 30, 2026, 02:00 UTC to Oct 30, 2026, 03:30 UTC&lt;/p&gt;&lt;p&gt;Writes &lt;strong&gt;pause&lt;/strong&gt; briefly&lt;/p&gt;"
	expect(renderAtomFeed(snapshot, "https://status.acme.example")).toContain(`<content type="html">${body}<`)
	expect(renderRssFeed(snapshot, "https://status.acme.example")).toContain(`<description>${body}<`)
})

describe("feed dates", () => {
	it("never dates the feed at a maintenance still to come", () => {
		const start = Num.sum(FIXTURE_NOW, 3_600_000)
		const snapshot = makeSnapshot({
			incidents: [
				makeIncident("m", {
					kind: "maintenance",
					status: "scheduled",
					startedAt: start,
					updates: [],
				}),
			],
		})
		expect(renderAtomFeed(snapshot, "https://status.acme.example")).toContain(
			`<updated>${DateTime.formatIso(DateTime.makeUnsafe(snapshot.generatedAt))}</updated>`,
		)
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
			allMatches(html, /name="incidentId" value="([^"]+)"/gu),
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
})

/** A snapshot carrying `theme` as-is, skipping decode the way a corrupted edge copy could. */
const themed = (theme: StatusPageTheme): StatusPageSnapshot => {
	const snapshot = makeSnapshot()
	return { ...snapshot, page: { ...snapshot.page, theme } }
}

const styleOf = (html: string): string => captured(html, /<style[^>]*>([\s\S]*?)<\/style>/u, 1)

it("page theme", () => {
	{
		// follows the visitor's scheme in auto, with both token sets
		const css = styleOf(renderPage(themed(DEFAULT_STATUS_PAGE_THEME), live, FIXTURE_NOW))
		expect.soft(css).toContain("color-scheme:light dark")
		expect.soft(css).toContain("@media (prefers-color-scheme:dark)")
	}
	{
		// forces dark with one token set, its background and no media query
		const css = styleOf(
			renderPage(
				themed({ ...DEFAULT_STATUS_PAGE_THEME, appearance: "dark", background: "#101820" }),
				live,
				FIXTURE_NOW,
			),
		)
		expect.soft(css).toContain("color-scheme:dark;")
		expect.soft(css).not.toContain("prefers-color-scheme")
		expect.soft(css).toContain("--bg:#101820")
		expect.soft(allMatches(css, /--bg:/gu)).toHaveLength(1)
	}
	{
		// ignores the colour overrides in auto but keeps the accent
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
		expect.soft(css).not.toContain("#101820")
		expect.soft(css).not.toContain("#fedcba")
		// Readable on the light background only, so one mode carries it.
		expect.soft(allMatches(css, /--link:#1d4ed8/gu)).toHaveLength(1)
	}
	{
		// drops a hostile value in any theme field instead of letting it reach CSS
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
		expect.soft(html).not.toContain("opacity:0")
		expect.soft(html).not.toContain("alert(1)")
		expect.soft(css).toContain("--bg:#000000")
		expect.soft(css).toContain("--radius:8px")
		expect.soft(css).toMatch(/--font:ui-sans-serif/u)
		expect.soft(styleOf(html)).toContain(":root{--shadow:0px 1px 2px 0px rgba(0,0,0,0.18)}")
	}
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

describe("link previews", () => {
	const metaOf = (html: string, key: string): string =>
		captured(html, new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)">`, "u"), 1)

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
