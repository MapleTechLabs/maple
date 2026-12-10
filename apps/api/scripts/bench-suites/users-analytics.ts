/**
 * The Users page's Analytics tab: the five reads behind its panels, over the tab's default three
 * months, for a small, a mid-size and a large org. Edit the orgs and the end to a populated
 * snapshot (days are counted from 1970-01-01); lifecycle and retention look a year back whatever
 * the window.
 */
import * as CH from "@maple/query-engine/ch"
import * as Bench from "@maple-dev/effect-orm/benchmark"
import { OrgId } from "@maple/domain"

/** 2026-12-04, counted from 1970-01-01. */
const END_DAY = 20_791
const START_DAY = END_DAY - 91
const HISTORY_DAYS = 366

const SCOPES = {
	all: { namespaces: [], services: [] },
	namespace: { namespaces: ["production"], services: [], eventServices: ["api", "billing"] },
	service: { namespaces: [], services: ["api"], eventServices: ["api"] },
} satisfies Record<string, CH.UserAnalyticsScope>

const cases = (org: string, scopeName: keyof typeof SCOPES) => {
	const scope: CH.UserAnalyticsScope = SCOPES[scopeName]
	const inputs = { orgId: OrgId.make(org) }
	const window = { startDay: START_DAY, endDay: END_DAY }
	const year = { ...window, historyDay: END_DAY - HISTORY_DAYS }
	const id = (name: string) => `users-analytics/${name}/${org}/${scopeName}`
	return [
		Bench.query({
			id: id("active-series"),
			inputs,
			compile: (i) => CH.compile(CH.usersActiveSeriesQuery(scope, window), i),
			results: "ordered",
		}),
		Bench.query({
			id: id("engagement"),
			inputs,
			compile: (i) => CH.compile(CH.usersEngagementQuery(scope, { endDay: END_DAY }), i),
			results: "ordered",
		}),
		...(["day", "week", "month"] as const).map((interval) =>
			Bench.query({
				id: id(`lifecycle-${interval}`),
				inputs,
				compile: (i) => CH.compile(CH.usersLifecycleQuery(scope, { interval, ...year }), i),
				results: "ordered",
			}),
		),
		...(
			[
				["day", 14],
				["week", 12],
				["month", 12],
			] as const
		).map(([interval, periods]) =>
			Bench.query({
				id: id(`retention-${interval}`),
				inputs,
				compile: (i) => CH.compile(CH.usersRetentionQuery(scope, { interval, periods, ...year }), i),
				results: "ordered",
			}),
		),
		...(scopeName === "all"
			? [
					Bench.query({
						id: id("scopes"),
						inputs,
						compile: (i) =>
							CH.compileUnion(
								CH.usersScopesQuery({
									namespaces: [],
									serviceNamespaces: [
										["api", "production"],
										["billing", "production"],
									],
									...window,
								}),
								i,
							),
						results: "unordered",
					}),
				]
			: []),
	]
}

export default Bench.defineSuite({
	name: "users-analytics",
	dataset: "replace-with-your-snapshot-revision",
	cases: [
		...cases("org_small", "all"),
		...cases("org_mid", "all"),
		...cases("org_big", "all"),
		...cases("org_big", "namespace"),
		...cases("org_big", "service"),
	],
})
