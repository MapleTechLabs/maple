/**
 * Fixtures for the page renders. Every number is invented (this repo is public): the shape follows a
 * plausible spread across the tiers, not Maple's real counts.
 */
import { Array as Arr, Number as Num, Option, String as Str } from "effect"
import {
	FEATURES,
	type FeatureDef,
	type FeatureKey,
	type FeatureOrgRow,
	type FeatureOrgsView,
	type FeatureSummary,
	type InventoryView,
	tierOf,
	WEEKS_SHOWN,
	type WindowStats,
} from "../model"

const NOW = Date.UTC(2026, 11, 20, 14, 30)
const HOUR = 3_600_000
const DAY = 86_400_000
const ACTIVE_30 = 120

const defOf = (key: FeatureKey): FeatureDef =>
	Option.getOrThrow(Arr.findFirst(FEATURES, (def): boolean => def.key === key))

/** A small stable number per key, so the invented values differ by feature but never by run. */
const seedOf = (key: string): number =>
	Arr.reduce(Str.split(key, ""), 7, (sum, char) =>
		Num.remainder(
			Num.sum(Num.multiply(sum, 31), Str.charCodeAt(char, 0).pipe(Option.getOrElse(() => 0))),
			97,
		),
	)

const scaled = (value: number, factor: number): number => Num.round(Num.multiply(value, factor), 0)

const stats = (orgs: number, factor: number, comesBack: number, seed: number): WindowStats => {
	const windowOrgs = Num.clamp(scaled(orgs, factor), { minimum: 0, maximum: Num.sum(ACTIVE_30, 30) })
	const drift = Num.subtract(Num.remainder(seed, 5), 2)
	return {
		orgs: windowOrgs,
		prevOrgs: Num.clamp(Num.subtract(windowOrgs, drift), { minimum: 0, maximum: 180 }),
		repeatOrgs: scaled(windowOrgs, comesBack),
		payingOrgs: scaled(windowOrgs, 0.6),
		events: Num.multiply(windowOrgs, Num.multiply(Num.sum(seed, 3), 1_250)),
	}
}

/** Per-feature trend from the seed: growing, flat or fading toward this week's count. */
const weeklyOf = (orgs7: number, seed: number): ReadonlyArray<number> =>
	Arr.makeBy(WEEKS_SHOWN, (week) => {
		const wobble = Num.subtract(Num.remainder(Num.sum(Num.multiply(seed, Num.sum(week, 3)), week), 5), 2)
		const slope = Num.multiply(Num.subtract(Num.remainder(seed, 3), 1), 0.05)
		const weeksBack = Num.subtract(Num.decrement(WEEKS_SHOWN), week)
		const factor = Num.clamp(Num.subtract(1, Num.multiply(slope, weeksBack)), {
			minimum: 0.2,
			maximum: 1.8,
		})
		return Num.clamp(Num.sum(scaled(orgs7, factor), orgs7 > 2 ? wobble : 0), { minimum: 0, maximum: 180 })
	})

interface Spec {
	readonly key: FeatureKey
	readonly orgs: number
	/** Share of orgs active on 3+ days. */
	readonly comesBack?: number
	readonly ever?: { readonly orgs: number; readonly first30d: number }
	readonly dataThrough?: number
}

const summaryOf = (spec: Spec): FeatureSummary => {
	const seed = seedOf(spec.key)
	const comesBack = spec.comesBack ?? 0.55
	const day30 = stats(spec.orgs, 1, comesBack, seed)
	const day7 = stats(spec.orgs, 0.72, Num.multiply(comesBack, 0.7), seed)
	return {
		def: defOf(spec.key),
		windows: {
			7: day7,
			30: day30,
			90: stats(spec.orgs, 1.18, Num.min(Num.multiply(comesBack, 1.2), 1), seed),
		},
		weekly: weeklyOf(day7.orgs, seed),
		ever: spec.ever ?? null,
		tier: tierOf(day30, ACTIVE_30),
		dataThrough: spec.dataThrough ?? null,
	}
}

const SPECS: ReadonlyArray<Spec> = [
	{ key: "traces", orgs: 112, comesBack: 0.9 },
	{ key: "metrics", orgs: 101, comesBack: 0.85 },
	{ key: "logs", orgs: 99, comesBack: 0.85 },
	{ key: "mcp", orgs: 95, comesBack: 0.6 },
	{ key: "page_services", orgs: 92, comesBack: 0.7 },
	{ key: "smart_alerts", orgs: 90, comesBack: 0.8 },
	{ key: "custom_alert_rules", orgs: 75, comesBack: 0.75 },
	{ key: "page_dashboards", orgs: 70, comesBack: 0.55 },
	{ key: "pg_api_keys", orgs: 66, comesBack: 0.2, ever: { orgs: 114, first30d: 13 } },
	{ key: "page_errors", orgs: 62, comesBack: 0.5 },
	{ key: "session_replay", orgs: 53, comesBack: 0.6 },
	{ key: "product_analytics", orgs: 53, comesBack: 0.55 },
	{ key: "llm_observability", orgs: 46, comesBack: 0.6 },
	{ key: "page_code_review", orgs: 46, comesBack: 0.4 },
	{ key: "page_status_pages", orgs: 46, comesBack: 0.15 },
	{ key: "pg_mcp_clients", orgs: 44, comesBack: 0.3, ever: { orgs: 90, first30d: 11 } },
	{ key: "ci_visibility", orgs: 42, comesBack: 0.55 },
	{ key: "pg_dashboards", orgs: 40, comesBack: 0.3, ever: { orgs: 97, first30d: 9 } },
	{ key: "uptime_checks", orgs: 35, comesBack: 0.9 },
	{ key: "page_security", orgs: 35, comesBack: 0.12 },
	{ key: "pg_alert_rules", orgs: 33, comesBack: 0.3, ever: { orgs: 84, first30d: 3 } },
	{ key: "ai_chat", orgs: 24, comesBack: 0.2 },
	{ key: "api_ios_app", orgs: 20, comesBack: 0.45 },
	{ key: "infra_metrics", orgs: 20, comesBack: 0.8 },
	{ key: "cost_data", orgs: 15, comesBack: 0.6 },
	{ key: "search_console", orgs: 13, comesBack: 0.7 },
	{ key: "person_properties", orgs: 11, comesBack: 0.6 },
	{ key: "slos", orgs: 3, comesBack: 1 },
	{ key: "pg_scrape_targets", orgs: 3, comesBack: 0.4, ever: { orgs: 11, first30d: 1 } },
	{ key: "page_recommendations", orgs: 3, comesBack: 0 },
	{ key: "page_anomalies", orgs: 2, comesBack: 0 },
	{ key: "profiling", orgs: 2, comesBack: 0.5 },
	{ key: "aws_metrics", orgs: 1, comesBack: 1 },
	{ key: "pg_oncall", orgs: 1, comesBack: 0, ever: { orgs: 2, first30d: 0 } },
	{ key: "pg_ingest_rules", orgs: 1, comesBack: 0, ever: { orgs: 9, first30d: 1 } },
	{ key: "llm_evals", orgs: 0 },
]

const okRun = {
	startedAt: Num.subtract(NOW, Num.multiply(HOUR, 2)),
	finishedAt: Num.subtract(NOW, Num.multiply(HOUR, 2)),
	status: "ok",
	error: null,
} as const

export const populatedInventory: InventoryView = {
	generatedAt: NOW,
	activeOrgs: { 7: 98, 30: ACTIVE_30, 90: 151 },
	payingOrgs: 72,
	features: Arr.map(SPECS, summaryOf),
	collector: {
		collectedThrough: Num.subtract(NOW, Num.multiply(HOUR, 2)),
		newestThrough: Num.subtract(NOW, HOUR),
		lastRun: okRun,
	},
}

/** A source added later is still backfilling; the rest are current. */
export const BACKFILL_THROUGH = Date.UTC(2026, 9, 2)

export const backfillingInventory: InventoryView = {
	...populatedInventory,
	features: Arr.map(SPECS, (spec) =>
		summaryOf(spec.key === "profiling" ? { ...spec, dataThrough: BACKFILL_THROUGH } : spec),
	),
}

export const neverCollectedInventory: InventoryView = {
	generatedAt: NOW,
	activeOrgs: { 7: 0, 30: 0, 90: 0 },
	payingOrgs: 0,
	features: [],
	collector: {
		collectedThrough: null,
		newestThrough: null,
		lastRun: { startedAt: Num.subtract(NOW, 600_000), finishedAt: null, status: "running", error: null },
	},
}

/** The last run failed; the error carries markup that must render as text. */
export const MALICIOUS_ERROR = `Tinybird 502 on org_feature_daily <script>alert("x")</script> & "quotes"`

export const lastRunErrorInventory: InventoryView = {
	...populatedInventory,
	collector: {
		collectedThrough: Num.subtract(NOW, Num.multiply(HOUR, 26)),
		newestThrough: Num.subtract(NOW, Num.multiply(HOUR, 26)),
		lastRun: {
			startedAt: Num.subtract(NOW, HOUR),
			finishedAt: Num.subtract(NOW, Num.multiply(HOUR, 1)),
			status: "error",
			error: MALICIOUS_ERROR,
		},
	},
}

export const MALICIOUS_ORG_ID = `org_<img src=x onerror="alert(1)">`

const ORG_IDS = [
	"org_2pQx7Lw0ZkAqv9JcE1bN4tRmY8s",
	"org_2rK3hV9cTnB6sWq0dLzX5yPa1uG",
	"org_2mF8jD4eYwH1oNc7tKbR3vSx6qL",
	"org_2tB5nQ0gZr7pXk2wJhM9cVd4yEa",
	"org_2vC1kW6sLy3qTn8bFdR0hPz5xJm",
	"org_2xH9dA3fUe0rMb6tKwN2sQc7vLp",
	"org_2zL4pS8hBq1wYn5cGtD7rXk0mFv",
	"org_2bN6tR2kJx9sWd3eQyH8mCv1zPa",
	MALICIOUS_ORG_ID,
]

const PLANS = ["team", "startup", "team", "enterprise", "startup", null, "team", "free", "startup"]

export const featureWithOrgs: FeatureOrgsView = {
	def: defOf("session_replay"),
	window: 30,
	orgs: Arr.map(ORG_IDS, (orgId, index): FeatureOrgRow => {
		const seed = seedOf(orgId)
		const plan = Option.getOrNull(Option.flatMap(Arr.get(PLANS, index), Option.fromNullishOr))
		return {
			orgId,
			activeDays: Num.sum(Num.remainder(seed, 27), 1),
			events: Num.multiply(Num.sum(seed, 1), 3_917),
			lastSeen: Num.subtract(Date.UTC(2026, 11, 20), Num.multiply(DAY, Num.remainder(seed, 6))),
			plan,
			paying: plan !== null && plan !== "free",
		}
	}),
}

export const featureEmpty: FeatureOrgsView = { def: defOf("llm_evals"), window: 30, orgs: [] }
