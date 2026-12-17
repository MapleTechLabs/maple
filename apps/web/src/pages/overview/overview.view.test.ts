// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the Overview shows for what its reads answered: the alert strip, the health rail and its
// caveats, the cards' empty copy, the setup card and the analyst's verdict. Rendered on the server
// with fixture reads, as the Foldkit page's scene tests drew it.
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { componentHtml, effectUiHtml } from "@maple/views/testing/render"
import { CHART_SPEC_ATTRIBUTE, decodeChartSpec } from "@maple/views/charts/chart-spec"
import * as AsyncData from "@maple/views/data/async-data"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Result, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { AUTO } from "../../data/overview-layout"
import { TEST_TRACE_SERVICE } from "../../kit/own-services"
import { DEFAULT_QUICK_START_STATE } from "../onboarding/model/quick-start-state"
import { STATES } from "./analyst-fixture-data"
import { analystFixtureLayer, analystFixtureProps } from "./analyst-fixtures"
import { AnalystOverviewNoDeps } from "./AnalystOverview"
import {
	ABSENT,
	ANOMALY_RULE,
	CHECKOUT_RULE,
	incident,
	LATENCY_RULE,
	PRESENT,
	SEARCH_RULE,
	SERIES,
	SNAPSHOT,
} from "./fixture-data"

const SERIES_POINT = Arr.getUnsafe(SERIES, 0)
import { LOADED, type OverviewAnswers, overviewFixtureLayer, overviewFixtureProps } from "./fixtures"
import { LAB_SOURCES } from "../../lab/cost-fixture"
import { NO_INTEGRATIONS_CONNECTED } from "../../data/infra-surfaces"
import { OperatorOverviewNoDeps } from "./OperatorOverview"
import { MetricsGrid } from "./Metrics"
import type { OverviewPoint } from "./data"

const ENTITIES: ReadonlyArray<readonly [string, string]> = [
	["&#39;", "'"],
	["&quot;", '"'],
	["&lt;", "<"],
	["&gt;", ">"],
	["&amp;", "&"],
]

const decode = (text: string) =>
	Arr.reduce(ENTITIES, text, (out, [entity, char]) => Str.replaceAll(entity, char)(out))

/** What a reader sees: the markup's text, one space between runs. */
const textOf = (html: string) =>
	Str.trim(decode(Str.replace(/\s+/g, " ")(Str.replace(/<[^>]*>/g, " ")(html))))

/** Each link's text and target. */
const linksOf = (html: string) =>
	Arr.map(Arr.fromIterable(Str.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)(html)), (match) => ({
		href: decode(
			Option.getOrElse(Option.fromNullishOr(/href="([^"]*)"/.exec(match[1] ?? "")?.[1]), () => ""),
		),
		text: textOf(match[2] ?? ""),
	}))

const hrefOfLink = (html: string, text: string) =>
	Option.getOrUndefined(Arr.findFirst(linksOf(html), (link) => link.text === text))?.href

const operator = (answers: OverviewAnswers) =>
	componentHtml(
		OperatorOverviewNoDeps,
		overviewFixtureProps("org_view", {}, answers),
		overviewFixtureLayer(answers),
	)

const ok = <A>(value: A) => Result.succeed(value)
const failed = Result.fail(toLoadFailure("boom"))

beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("personalized overview", () => {
	it("shows data when the optional sections are added in the lab", async () => {
		const text = textOf(
			await operator({
				...LOADED,
				home: { layout: { ...AUTO, order: ["web", "agents", "deployments", "errors"] }, visits: [] },
			}),
		)
		expect(text).toContain("Visitors")
		expect(text).toContain("tokens")
		expect(text).toContain("event")
		expect(text).toContain("Deployments")
		expect(text).toContain("billing-worker")
		expect(text).not.toContain("No deployments recorded")
	})

	it("says at page level that alerts could not be read when Services is hidden", async () => {
		const hidden = { layout: { ...AUTO, order: ["reviews"] }, visits: [] } as const
		const text = textOf(await operator({ ...LOADED, incidents: "failed", home: hidden }))
		expect(text).toContain("Couldn't load alert status")
		expect(text).toContain("Firing alerts are not shown.")
		expect(textOf(await operator({ ...LOADED, home: hidden }))).not.toContain(
			"Couldn't load alert status",
		)
	})

	it("says alerts could not be read when the Services card cannot, because its snapshot failed too", async () => {
		const text = textOf(await operator({ ...LOADED, incidents: "failed", snapshot: failed }))
		expect(text).toContain("Firing alerts are not shown.")
	})

	it("says alerts could not be read while the Services card still waits for its rows", async () => {
		const text = textOf(await operator({ ...LOADED, incidents: "failed", snapshot: null }))
		expect(text).toContain("Couldn't load alert status")
	})

	it("waits for a live infrastructure answer before pitching its setup", async () => {
		const answers = { ...LOADED, home: { layout: { ...AUTO, order: ["services"] }, visits: [] } } as const
		const props = overviewFixtureProps("org_view", {}, answers)
		const withInfra = (presence: [] | null, isConfirmed: boolean) =>
			componentHtml(
				OperatorOverviewNoDeps,
				{
					...props,
					context: {
						...props.context,
						infra: {
							presence,
							isPresenceFailed: false,
							isConfirmed,
							integrations: NO_INTEGRATIONS_CONNECTED,
							remembered: [],
						},
					},
				},
				overviewFixtureLayer(answers),
			)
		// Only what the last visit remembered: the probe has not answered yet.
		expect(textOf(await withInfra(null, false))).not.toContain("Connect infrastructure")
		// A lookup or a refresh failed: the empty answer that stands does not say nothing is connected.
		expect(textOf(await withInfra([], false))).not.toContain("Connect infrastructure")
		expect(textOf(await withInfra([], true))).toContain("Connect infrastructure")
	})

	it("says what the infrastructure discovery could not tell, and waits for it over a remembered list", async () => {
		const answers = { ...LOADED, home: { layout: { ...AUTO, order: ["infra"] }, visits: [] } } as const
		const props = overviewFixtureProps("org_view", {}, answers)
		const card = async (presence: ReadonlyArray<"hosts"> | null, isConfirmed: boolean) =>
			textOf(
				await componentHtml(
					OperatorOverviewNoDeps,
					{
						...props,
						context: {
							...props.context,
							infra: {
								presence,
								isPresenceFailed: false,
								isConfirmed,
								integrations: NO_INTEGRATIONS_CONNECTED,
								remembered: [],
							},
						},
					},
					overviewFixtureLayer(answers),
				),
			)
		const partial = "Couldn't check every infrastructure source."
		const none = "No infrastructure sources reported in the last hour."
		expect(await card([], false)).toContain(partial)
		expect(await card([], true)).toContain(none)
		// The empty list is only what the last visit remembered: the probe has not answered.
		const waiting = await card(null, false)
		expect(waiting).not.toContain(none)
		expect(waiting).not.toContain(partial)
		// Hosts answered, but a status lookup beside them failed.
		const some = await card(["hosts"], false)
		expect(some).toContain("Hosts")
		expect(some).toContain(partial)
		expect(await card(["hosts"], true)).not.toContain(partial)
	})

	it("explains the suggested cards when the saved order names none this viewer may see", async () => {
		const answers = {
			...LOADED,
			home: { layout: { ...AUTO, order: ["deployments"] }, visits: [] },
		} as const
		const props = overviewFixtureProps("org_view", {}, answers)
		const viewer = {
			userId: "member",
			telemetry: true,
			deployments: false,
			budgets: false,
			reviews: false,
		}
		const html = await componentHtml(
			OperatorOverviewNoDeps,
			{ ...props, context: { ...props.context, overviewViewer: viewer } },
			overviewFixtureLayer(answers),
		)
		const text = textOf(html)
		expect(text).toContain("Why these sections?")
		expect(text).not.toContain("Your layout, saved in this browser.")
	})

	it("does not call a size saved for a card the viewer may no longer see their layout", async () => {
		const layout = {
			...AUTO,
			order: ["deployments"],
			cards: [{ id: "deployments", size: "l", view: null }],
		} as const
		const answers = { ...LOADED, home: { layout, visits: [] } } as const
		const props = overviewFixtureProps("org_view", {}, answers)
		const viewer = {
			userId: "member",
			telemetry: true,
			deployments: false,
			budgets: false,
			reviews: false,
		}
		const text = textOf(
			await componentHtml(
				OperatorOverviewNoDeps,
				{ ...props, context: { ...props.context, overviewViewer: viewer } },
				overviewFixtureLayer(answers),
			),
		)
		expect(text).toContain("Why these sections?")
		expect(text).not.toContain("Your layout, saved in this browser.")
	})

	it("keeps Code reviews a card to add for a viewer who may not set it up", async () => {
		const answers = {
			...LOADED,
			isUnconnected: true,
			home: { layout: { ...AUTO, order: ["services"] }, visits: [] },
		} as const
		const props = overviewFixtureProps("org_view", {}, answers)
		const viewer = {
			userId: "member",
			telemetry: true,
			deployments: true,
			budgets: false,
			reviews: false,
		}
		const html = await componentHtml(
			OperatorOverviewNoDeps,
			{ ...props, context: { ...props.context, overviewViewer: viewer } },
			overviewFixtureLayer(answers),
		)
		expect(html).toContain('aria-label="Add Code reviews"')
		expect(textOf(html)).not.toContain("Set up code reviews")
	})

	it("shows the provider breakdown the Cloud cost card was switched to", async () => {
		const layout = { ...AUTO, cards: [{ id: "cost", size: null, view: "provider" }] } as const
		const html = await operator({ ...LOADED, home: { layout, visits: [] } })
		expect(html).toContain('aria-label="Cloud cost options"')
		expect(html).not.toContain('aria-label="Daily cloud cost by provider"')
	})

	it("offers a linked billing source that has not synced as a card to add, not as setup", async () => {
		const home = { layout: { ...AUTO, order: ["reviews"] }, visits: [] } as const
		const html = await operator({ ...LOADED, costSources: LAB_SOURCES.pending, home })
		expect(html).toContain('aria-label="Add Cloud cost"')
		// The tile's name is its label, so its description is tied on for a screen reader.
		expect(html).toContain('aria-describedby="overview-add-cost-about"')
		expect(html).toContain('id="overview-add-cost-about"')
		expect(textOf(html)).not.toContain("Connect a billing source")
	})

	it("respects muted suggestions and keeps open incidents visible when rules fail", async () => {
		const text = textOf(
			await operator({
				...LOADED,
				rules: "failed",
				home: { layout: { ...AUTO, suggestions: false }, visits: [] },
			}),
		)
		expect(text).toContain("Checkout errors")
		expect(text).not.toContain("Preview budget alerts")
		expect(text).not.toContain("Explore the service map")
	})

	it("shows connected sources and one contextual suggestion", async () => {
		const html = await operator({ ...LOADED, home: { layout: AUTO, visits: [] } })
		const text = textOf(html)
		expect(text).toContain("Why these sections?")
		expect(text).toContain("Preview budget alerts")
		expect(text).toContain("6 hosts")
		expect(text).toContain("PRs reviewed")
		expect(text).toContain("Status reflects active alerts")
		expect(text).not.toContain("Explore the service map")
		expect(text).not.toContain("Total logs")
		expect(hrefOfLink(html, "Cloud cost")).toContain("timePreset=2w")
		expect(hrefOfLink(html, "Code reviews")).toContain("timePreset=30d")
	})
	it("holds the suggested cards until the probes that rank them answer, so none jump in later", async () => {
		const html = await operator({ ...LOADED, presence: null, home: { layout: AUTO, visits: [] } })
		const text = textOf(html)
		expect(text).not.toContain("Cloud cost")
		expect(text).not.toContain("Code reviews")
		expect(html).toContain('aria-busy="true"')
		// A saved order needs no ranking, so it draws at once.
		const saved = textOf(
			await operator({
				...LOADED,
				presence: null,
				home: { layout: { ...AUTO, order: ["cost", "reviews"] }, visits: [] },
			}),
		)
		expect(saved).toContain("Cloud cost")
		expect(saved).toContain("Code reviews")
	})
	it("names the infrastructure sources it could not check instead of reporting no findings", async () => {
		const html = await operator({
			...LOADED,
			infraReadings: {},
			home: {
				layout: {
					...AUTO,
					order: ["infra"],
					cards: [{ id: "infra", size: null, view: "findings" }],
				},
				visits: [],
			},
		})
		const text = textOf(html)
		expect(text).toContain("Couldn't check Hosts")
		expect(text).not.toContain("No findings in the last hour.")
	})
	it("honors a reviews-only layout while keeping active alerts", async () => {
		const html = await operator({
			...LOADED,
			home: { layout: { ...AUTO, order: ["reviews"] }, visits: [] },
		})
		const text = textOf(html)
		expect(text).toContain("Your layout")
		expect(text).toContain("Go back to suggested")
		expect(text).toContain("Code reviews")
		expect(text).toContain("Firing now")
		expect(text).not.toContain("Status reflects active alerts")
		// The hidden sections are offered as cards to add, not shown.
		expect(text).toContain("More for your Overview")
		expect(html).toContain('aria-label="Add Cloud cost"')
		expect(html).not.toContain('aria-label="Reorder Cloud cost"')
		expect(html).not.toContain('aria-label="Reorder Infrastructure health"')
	})
})
describe("overview alert strip and health", () => {
	it("names the firing rule, counts the enabled rules firing and the services by health", async () => {
		const html = await operator(LOADED)
		const text = textOf(html)
		expect(text).toContain("Firing now")
		expect(hrefOfLink(html, "Checkout errors")).toBe(`/alerts/rules/${CHECKOUT_RULE}`)
		expect(text).toContain("critical")
		expect(hrefOfLink(html, "1 of 4 enabled rules firing →")).toBe("/alerts")
		expect(
			Arr.some(linksOf(html), (link) => Str.startsWith("/services?")(link.href) && link.text === ""),
		).toBe(true)
		expect(text).toContain("Status reflects active alerts and baseline anomalies.")
	})

	it("an open anomaly-rule incident is an open anomaly, not a firing incident", async () => {
		const alone = await operator({
			...LOADED,
			incidents: [
				incident({ ruleId: ANOMALY_RULE, ruleName: "Latency anomaly", signalType: "anomaly" }),
			],
		})
		expect(textOf(alone)).not.toContain("Firing now")
		expect(hrefOfLink(alone, "1 open anomaly →")).toBe("/alerts?signal=anomaly")
		const beside = await operator({
			...LOADED,
			incidents: [
				incident({ ruleId: ANOMALY_RULE, ruleName: "Latency anomaly", signalType: "anomaly" }),
				incident({ ruleId: CHECKOUT_RULE, ruleName: "Checkout errors", severity: "warning" }),
			],
		})
		expect(hrefOfLink(beside, "Checkout errors")).toBe(`/alerts/rules/${CHECKOUT_RULE}`)
		expect(textOf(beside)).toContain("warning")
		expect(hrefOfLink(beside, "1 open anomaly →")).toBe("/alerts?signal=anomaly")
	})

	it("one rule firing for several groups is one rule with its group count", async () => {
		const groups = Arr.map(["us", "eu", "ap"], (groupKey) =>
			incident({
				ruleId: SEARCH_RULE,
				ruleName: "Rule cannot evaluate",
				groupKey,
				severity: "warning",
				signalType: "raw_query",
			}),
		)
		const html = await operator({
			...LOADED,
			incidents: groups,
			rules: [CHECKOUT_RULE, SEARCH_RULE, LATENCY_RULE],
		})
		expect(hrefOfLink(html, "Rule cannot evaluate")).toBe(`/alerts/rules/${SEARCH_RULE}`)
		expect(textOf(html)).toContain("warning · 3 groups")
		expect(hrefOfLink(html, "1 of 3 enabled rules firing →")).toBe("/alerts")
	})

	it("several rules firing name a critical rule first, link the rest and count only enabled rules", async () => {
		// The critical rule has the fewest groups and the last name, so only severity puts it first.
		const incidents = [
			incident({
				ruleId: SEARCH_RULE,
				ruleName: "Rule cannot evaluate",
				groupKey: "us",
				severity: "warning",
			}),
			incident({
				ruleId: SEARCH_RULE,
				ruleName: "Rule cannot evaluate",
				groupKey: "eu",
				severity: "warning",
			}),
			incident({
				ruleId: SEARCH_RULE,
				ruleName: "Rule cannot evaluate",
				groupKey: "ap",
				severity: "warning",
			}),
			incident({ ruleId: LATENCY_RULE, ruleName: "API latency", groupKey: "us", severity: "warning" }),
			incident({ ruleId: LATENCY_RULE, ruleName: "API latency", groupKey: "eu", severity: "warning" }),
			incident({ ruleId: CHECKOUT_RULE, ruleName: "Checkout errors", severity: "critical" }),
		]
		// The latency rule was disabled; its incidents have not synced resolved yet.
		const html = await operator({
			...LOADED,
			incidents,
			rules: [CHECKOUT_RULE, SEARCH_RULE, "rule-4", "rule-5", "rule-6"],
		})
		const text = textOf(html)
		const positionOf = (needle: string) => Option.getOrThrow(Str.indexOf(needle)(text))
		expect(positionOf("Checkout errors")).toBeLessThan(positionOf("Rule cannot evaluate"))
		expect(hrefOfLink(html, "API latency")).toBeUndefined()
		expect(hrefOfLink(html, "+1 more")).toBe("/alerts")
		expect(hrefOfLink(html, "2 of 5 enabled rules firing →")).toBe("/alerts")
	})

	it("a rule with a critical group reads critical, and a strip with no enabled rule firing links to alerts", async () => {
		const incidents = [
			incident({
				ruleId: CHECKOUT_RULE,
				ruleName: "Checkout errors",
				groupKey: "us",
				severity: "warning",
			}),
			incident({
				ruleId: CHECKOUT_RULE,
				ruleName: "Checkout errors",
				groupKey: "eu",
				severity: "critical",
			}),
		]
		const html = await operator({ ...LOADED, incidents, rules: [SEARCH_RULE] })
		expect(textOf(html)).toContain("critical · 2 groups")
		expect(hrefOfLink(html, "View alerts →")).toBe("/alerts")
	})

	it("without live alerts the strip stays out instead of claiming all clear", async () => {
		const loading = textOf(await operator({ ...LOADED, incidents: null }))
		expect(loading).not.toContain("Firing now")
		const down = textOf(await operator({ ...LOADED, incidents: "failed" }))
		expect(down).not.toContain("Firing now")
		expect(down).not.toContain("View alerts")
	})

	it("health counts once the snapshot lands, even when the alert sync and anomaly read failed, and says what it left out", async () => {
		const both = textOf(await operator({ ...LOADED, incidents: "failed", anomalies: failed }))
		expect(both).toContain("Couldn't load alert status or anomalies")
		expect(both).toContain(`Services ${SNAPSHOT.length}`)
		const alerts = textOf(await operator({ ...LOADED, incidents: "failed", anomalies: ok([]) }))
		expect(alerts).toContain("Couldn't load alert status")
		// The notice says it once; the list's caption under it does not repeat it.
		expect(Str.split("Service health leaves out firing alerts.")(alerts)).toHaveLength(2)
		expect(alerts).not.toContain("Status reflects active alerts and baseline anomalies.")
		const anomalies = textOf(await operator({ ...LOADED, incidents: [], anomalies: failed }))
		expect(anomalies).toContain("Couldn't load anomalies")
		expect(anomalies).not.toContain("Couldn't load alert status")
	})
})

describe("overview empty cards and services", () => {
	it("a card handed no rows says so, and offers a wider range when the signal was seen", async () => {
		const text = textOf(await operator({ ...LOADED, logs: ok([]), presence: PRESENT }))
		expect(text).toContain("No data in this window")
		expect(text).toContain("Try a wider time range")
	})

	it("a signal never received shows the setup copy, not flat lines", async () => {
		const text = textOf(
			await operator({
				...LOADED,
				logs: ok([{ bucket: "2026-10-01 11:00:00", throughput: 0 }]),
				presence: { ...PRESENT, logs: { status: "absent", lastSeenMs: null } },
			}),
		)
		expect(text).toContain("No logs yet")
		expect(text).not.toContain("No data in this window")
	})

	it("when presence could not be read, an empty card gives no wider-range hint", async () => {
		const text = textOf(await operator({ ...LOADED, logs: ok([]), presence: "failed" }))
		expect(text).toContain("No data in this window")
		expect(text).not.toContain("Try a wider time range")
	})

	it("a new workspace shows skeletons, never the quiet-window copy, until presence answers", async () => {
		const waiting = await operator({
			...LOADED,
			snapshot: ok([]),
			series: ok([]),
			logs: ok([]),
			presence: null,
		})
		expect(textOf(waiting)).not.toContain("No services found")
		expect(textOf(waiting)).not.toContain("No data in this window")
		expect(waiting).toContain('aria-label="Loading')
		const absent = textOf(await operator({ ...LOADED, snapshot: ok([]), presence: ABSENT }))
		expect(absent).toContain("No services yet")
		expect(absent).not.toContain("No services found")
	})

	it("an absent signal shows the setup state before the warehouse answers", async () => {
		expect(
			textOf(await operator({ facets: ok({ environments: [], services: [] }), presence: ABSENT })),
		).toContain("No services yet")
	})

	it("a failed presence read falls back to the neutral empty copy", async () => {
		expect(textOf(await operator({ ...LOADED, snapshot: ok([]), presence: "failed" }))).toContain(
			"No services found",
		)
	})
})

const setup = (
	answers: Partial<NonNullable<OverviewAnswers["setup"]>>,
	presence: OverviewAnswers["presence"] = ABSENT,
) =>
	operator({
		...LOADED,
		presence,
		setup: { state: DEFAULT_QUICK_START_STATE, keys: "engineer", services: ok([]), ...answers },
	})

describe("overview setup checklist", () => {
	it("waiting for telemetry shows the connect card; demo services and the test trace do not count", async () => {
		expect(textOf(await setup({}))).toContain("Connect your app to see real data")
		expect(textOf(await setup({ services: ok(["demo-frontend"]) }))).toContain(
			"Connect your app to see real data",
		)
		const tested = textOf(await setup({ services: ok([TEST_TRACE_SERVICE]) }, PRESENT))
		expect(tested).toContain("Connect your app to see real data")
		expect(tested).toContain("Listening for your first trace")
	})

	it("a member's card labels the key it shows as the public one", async () => {
		const text = textOf(await setup({ keys: "member" }))
		expect(text).toContain("Public ingest key")
		expect(text).not.toContain("Private ingest key")
	})

	it("an org whose traces are older than the last hour is not asked to connect", async () => {
		expect(textOf(await setup({}, PRESENT))).not.toContain("Connect your app")
	})

	it("the waiting card holds until presence says whether traces ever arrived", async () => {
		expect(textOf(await setup({}, null))).not.toContain("Connect your app")
	})

	it("a real service turns the card into the first-trace celebration", async () => {
		const text = textOf(await setup({ services: ok(["demo-frontend", "checkout-api"]) }))
		expect(text).toContain("First trace received")
		expect(text).toContain("checkout-api is sending telemetry.")
	})

	it("nothing renders until the first read says whether data arrived", async () => {
		const text = textOf(await setup({ services: null }))
		expect(text).not.toContain("Connect your app")
		expect(text).not.toContain("First trace received")
	})

	it("a first read that fails shows the failure, not the waiting card", async () => {
		const text = textOf(await setup({ services: failed }))
		expect(text).toContain("Couldn't check whether your app is sending data")
		expect(text).not.toContain("Connect your app")
	})
})

const analyst = (state: (typeof STATES)[number]) =>
	componentHtml(AnalystOverviewNoDeps, analystFixtureProps(), analystFixtureLayer(state)).then(textOf)

describe("overview, analyst", () => {
	it("with nothing open or failing the verdict says so, backed by the counts", async () => {
		const text = await analyst("clear")
		expect(text).toContain("Everything is working.")
		expect(text).toContain("No open incidents · 5 of 5 uptime checks passing · 2 of 2 SLOs within budget")
	})

	it("open incidents, a failing check and troubled SLOs are named", async () => {
		const text = await analyst("attention")
		expect(text).toContain("2 incidents open. 1 check failing. 1 SLO burning. 1 SLO out of budget.")
		expect(text).toContain("Checkout p95 latency")
		expect(text).toContain("Search error rate")
	})

	it("an SLO that counts no events is listed as without data, not within budget or a problem", async () => {
		const text = await analyst("no-data")
		expect(text).toContain("Everything is working.")
		expect(text).toContain("1 of 2 SLOs within budget, 1 without data")
		expect(text).toContain("No traffic matches")
	})

	it("an org with nothing set up is told what is missing and who can add it", async () => {
		const text = await analyst("empty")
		expect(text).toContain("Nothing is monitored yet.")
		expect(text).toContain("No alert rules yet. An engineer on your team can set them up.")
		expect(text).toContain("No error data yet. An engineer on your team can connect your app.")
	})

	it("while the reads are out there is no verdict", async () => {
		const text = await analyst("loading")
		expect(text).not.toContain("Everything is working.")
		expect(text).toContain("Top errors")
	})

	it("a failed uptime read is named in the verdict while the other sections still show", async () => {
		const text = await analyst("failed")
		expect(text).toContain("No problems found, but uptime couldn't be checked.")
		expect(text).toContain("Couldn't load uptime checks")
		expect(text).toContain("No open incidents")
	})
})

const gridSpec = async (
	series: ReadonlyArray<OverviewPoint>,
	options: Readonly<{ colors: Readonly<Record<string, string>>; timeZone: string }>,
) => {
	const html = await effectUiHtml((h) =>
		MetricsGrid(h, {
			data: {
				overviewSeries: AsyncData.Success({ data: series }),
				logSeries: AsyncData.Success({ data: [] }),
				refinement: AsyncData.Success({ data: [] }),
				presence: AsyncData.Success({ data: PRESENT }),
			},
			charts: {},
			context: { ...options, isChartReady: true, nowMs: 0, useRefinement: false, pageFailureKeys: "" },
			handlers: { onRetry: () => null, onChart: () => null, onLinkedCursor: () => null },
		}),
	)
	const card = Option.getOrElse(
		Option.fromNullishOr(
			/data-linked-cursor-chart="throughput"[\s\S]*?data-linked-cursor-chart="error-rate"/.exec(
				html,
			)?.[0],
		),
		() => "",
	)
	const encoded = Option.fromNullishOr(new RegExp(`${CHART_SPEC_ATTRIBUTE}="([^"]*)"`).exec(card)?.[1])
	return { text: textOf(card), spec: Option.flatMap(Option.map(encoded, decode), decodeChartSpec) }
}

describe("overview metric cards", () => {
	it("a new series replaces the chart spec and the card's total", async () => {
		const { text, spec } = await gridSpec([{ ...SERIES_POINT, throughput: 250 }], {
			colors: {},
			timeZone: "UTC",
		})
		expect(text).toContain("250")
		expect(
			Option.map(spec, (value) =>
				value._tag === "FixedMetric" ? value.rows[0]?.throughput : undefined,
			),
		).toEqual(Option.some(250))
	})

	it("the theme's colours and the page's zone reach the chart specs", async () => {
		const { spec } = await gridSpec([SERIES_POINT], {
			colors: { "--chart-throughput": "#22c55e" },
			timeZone: "America/New_York",
		})
		expect(
			Option.map(spec, (value) =>
				value._tag === "FixedMetric"
					? { color: value.colors["throughput"], zone: value.timeZone }
					: undefined,
			),
		).toEqual(Option.some({ color: "#22c55e", zone: "America/New_York" }))
	})
})
