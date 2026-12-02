// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Schema, Array as Arr, Record as Rec } from "effect"
import type { Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import type { HealthIncident as Incident } from "../page/kit/service-health"
import { UiSchema } from "@effect/ui"
import { Html as EffectHtml } from "@effect/ui/html"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { nativeLabPage } from "../native/lab"
import { AlertFiringHero, heroSummaryOf } from "../native/pages/overview/Hero"
import type { Resources } from "../platform/resources"

// `/lab/anomaly-alerts`: the Overview's alert banner with open anomalies. The Inbox's Anomalies view is
// `/lab/alerts-hub?item=inbox-anomalies|inbox-anomalies-resolved|inbox-anomalies-service|rules-anomaly`,
// an anomaly rule's incident `/lab/incident`, its rule page `/lab/alert-rule?item=anomaly`, anomaly
// rules in the editor `/lab/rule-editor?item=anomaly-new|edit-anomaly-scoped|edit-anomaly-default`.

export const Flags = Schema.Struct({})
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.succeed({})

export const Model = Schema.Struct({})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({ Noop: {} })
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>

export const init = (): Return => ({ model: {} })

export const update = (model: Model): Return => ({ model })

export const breadcrumbs = () => [{ label: "Anomaly alerts" }]

// Rule ids are real UUIDs so each name links to its rule page.
const RULE_IDS = {
	errors: "0b9c6f2e-4a1d-4c7e-9a52-3f1d2c8e7a01",
	evaluate: "5d2e8a41-7c3b-4f9e-8b16-9a0c4e2d1f02",
	latency: "8f4a1c93-2e6d-4b5a-a7c8-1d3e5f7a9b03",
	queue: "c1e7b5d2-9f3a-4e8c-b6d4-2a8f0c1e3d04",
} as const
type LabRule = keyof typeof RULE_IDS
const RULE_NAMES = {
	errors: "Checkout error rate above 5%",
	evaluate: "Alert rule cannot evaluate",
	latency: "API p95 latency above 800ms",
	queue: "Queue depth growing",
} as const satisfies Record<LabRule, string>

const openIncident = (
	rule: LabRule,
	severity: Incident["severity"],
	signalType: Incident["signalType"] = "error_rate",
	groupKey: string | null = null,
): Incident => ({
	ruleId: RULE_IDS[rule],
	ruleName: RULE_NAMES[rule],
	status: "open",
	groupKey,
	severity,
	signalType,
})
// The four rules above are enabled, among 19 in all.
const BANNER_RULES = [...Rec.values(RULE_IDS), ...Arr.makeBy(15, (n) => `enabled-${n}`)]

// The Overview's alert strip in each case it draws (all clear draws none), each one captioned.
const BANNER_CASES: ReadonlyArray<readonly [string, ReadonlyArray<Incident>]> = [
	["Only an anomaly open", [openIncident("errors", "critical", "anomaly")]],
	["One rule firing", [openIncident("errors", "critical")]],
	[
		"One warning rule firing for three groups",
		Arr.map(["us", "eu", "ap"], (region) => openIncident("evaluate", "warning", "raw_query", region)),
	],
	[
		"Several rules firing and an anomaly open",
		[
			openIncident("errors", "critical", "anomaly"),
			openIncident("evaluate", "warning", "raw_query", "us"),
			openIncident("evaluate", "warning", "raw_query", "eu"),
			openIncident("latency", "critical", "p95_latency", "checkout"),
			openIncident("latency", "warning", "p95_latency", "cart"),
			openIncident("queue", "warning", "builder_query"),
			openIncident("errors", "warning"),
		],
	],
]

/** The Overview's alert strip (Effect UI), one captioned case under another. */
const OverviewBanners = EffectHtml.component({
	name: "OverviewBannersLab",
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) =>
		VStack(h, { gap: "6", className: "p-6" }).children(
			Arr.map(BANNER_CASES, ([caption, incidents]) =>
				VStack(h, { gap: "2" }).children(
					Typography(h, { size: "xs", tone: "muted" }).children(caption),
					...AlertFiringHero(h, heroSummaryOf(incidents, BANNER_RULES)),
				),
			),
		),
})

const overviewBanners = nativeLabPage("overview-banners", OverviewBanners, {})

export const view = (_model: Model, h: HtmlBuilder<Message>): Html => overviewBanners(h)
