/** The alerts hub in an HtmlScene on fixture reads, for its scene tests. */
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Record as Rec, Result, Option } from "effect"
import { NOW, ORG } from "../../../kit/alert-test-rows"
import type { HubModel } from "./def"
import { hubFixtureProps, hubSeed } from "./fixtures"
import { HubPageNoDeps } from "./HubPage"
import { HubMessage as Msg } from "./messages"
import type { Answer, HubAnswers } from "./states"
import { ReadHubClock } from "./writes"
import { run, button, link } from "../../../testing/scene-helpers"

/** The innermost elements whose text contains `value`, or matches it. */
export const text = (value: string | RegExp) =>
	typeof value === "string"
		? Locator.text(value)
		: Locator.make(`text ${String(value)}`, (root) => {
				const matches = (node: typeof root) => value.test(Locator.textOf(node))
				return Arr.filter(
					Locator.elements(root),
					(node) => matches(node) && !Arr.some(Locator.elements(node).slice(1), matches),
				)
			})
export const heading = (name: string | RegExp) => HtmlLocator.role("heading", { name })
export const inside = Locator.inside

export type Given = HubAnswers &
	Readonly<{
		/** Model fields over the seed the answers imply. */
		model?: Partial<HubModel> | undefined
		/** Self-hosted: no session to read, every permission held. */
		isSelfHosted?: boolean | undefined
		/** The org-wide namespace pin. */
		pinnedNamespace?: string | undefined
		/** When the schedules were read; the clock's own by default. */
		schedulesReadAtMs?: number | undefined
	}>

type Name =
	| "rules"
	| "incidents"
	| "states"
	| "destinations"
	| "rulesSnapshot"
	| "incidentsSnapshot"
	| "destinationsSnapshot"
	| "grants"
	| "deliveries"
	| "routingDeliveries"
	| "monitors"
	| "namespaces"
	| "slos"
	| "chains"
	| "schedules"
	| "members"
	| "silences"
	| "windows"
	| "flows"
	| "smartAlertsStatus"
	| "smartAlertsSettings"

const NAMES: ReadonlyArray<Name> = [
	"rules",
	"incidents",
	"states",
	"destinations",
	"rulesSnapshot",
	"incidentsSnapshot",
	"destinationsSnapshot",
	"grants",
	"deliveries",
	"routingDeliveries",
	"monitors",
	"namespaces",
	"slos",
	"chains",
	"schedules",
	"members",
	"silences",
	"windows",
	"flows",
	"smartAlertsStatus",
	"smartAlertsSettings",
]

const failureOf = (answer: Answer<unknown>) =>
	answer !== undefined && "failed" in answer ? toLoadFailure(new globalThis.Error(answer.failed)) : null

const valueOf = <A>(answer: Answer<A>): A | undefined =>
	answer !== undefined && "ok" in answer ? answer.ok : undefined

type Seeded = Readonly<{
	queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>
}>

/** What `options` gives each enabled query: a value, a failure, or nothing (it stays pending). */
const seedOf = (s: Seeded, options: Given) => {
	const live = <A>(rows: ReadonlyArray<A> | undefined, isFailed: boolean) =>
		rows !== undefined
			? { _tag: "Rows" as const, rows }
			: isFailed
				? { _tag: "Unavailable" as const }
				: undefined
	const isOverviewFailed = options.isSyncFailed === true
	const isDestinationsFailed = options.isDestinationsSyncFailed === true || isOverviewFailed
	const defaultOverviewSnapshotFailure = isOverviewFailed
		? ({ failed: "Live sync is unavailable." } as const)
		: undefined
	const defaultDestinationsSnapshotFailure = isDestinationsFailed
		? ({ failed: "Live sync is unavailable." } as const)
		: undefined
	const rulesSnapshot = options.rulesSnapshot ?? defaultOverviewSnapshotFailure
	const incidentsSnapshot = options.incidentsSnapshot ?? defaultOverviewSnapshotFailure
	const destinationsSnapshot = options.destinationsSnapshot ?? defaultDestinationsSnapshotFailure
	const schedules = valueOf(options.schedules)
	const values = {
		rules: live(options.rules, isOverviewFailed),
		incidents: live(options.incidents, isOverviewFailed),
		states: options.states,
		destinations: live(options.destinations, isDestinationsFailed),
		rulesSnapshot: valueOf(rulesSnapshot),
		incidentsSnapshot: valueOf(incidentsSnapshot),
		destinationsSnapshot: valueOf(destinationsSnapshot),
		grants: options.isSelfHosted === true ? undefined : options.grants,
		deliveries: valueOf(options.deliveries),
		routingDeliveries: valueOf(options.routingDeliveries),
		monitors: valueOf(options.monitors),
		namespaces: valueOf(options.namespaces),
		slos: valueOf(options.slos),
		chains: valueOf(options.chains),
		schedules: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(schedules), (schedules) => ({
				schedules,
				readAtMs: options.schedulesReadAtMs ?? options.model?.nowMs ?? NOW,
			})),
		),
		members: options.members,
		silences: valueOf(options.silences),
		windows: valueOf(options.windows),
		flows: valueOf(options.flows),
		smartAlertsStatus: valueOf(options.smartAlertsStatus),
		smartAlertsSettings: valueOf(options.smartAlertsSettings),
	} satisfies Record<Name, unknown>
	const failed = {
		rules: undefined,
		incidents: undefined,
		states: undefined,
		destinations: undefined,
		rulesSnapshot,
		incidentsSnapshot,
		destinationsSnapshot,
		grants: undefined,
		members: undefined,
		deliveries: options.deliveries,
		routingDeliveries: options.routingDeliveries,
		monitors: options.monitors,
		namespaces: options.namespaces,
		slos: options.slos,
		chains: options.chains,
		schedules: options.schedules,
		silences: options.silences,
		windows: options.windows,
		flows: options.flows,
		smartAlertsStatus: options.smartAlertsStatus,
		smartAlertsSettings: options.smartAlertsSettings,
	} satisfies Record<Name, Answer<unknown>>
	const failedOf = (name: Name): Answer<unknown> => failed[name]
	const model = { ...hubSeed(options), ...options.model }
	const enabled = (name: string) =>
		name === "rulesSnapshot" || name === "incidentsSnapshot"
			? model.isSnapshotRequested
			: name === "destinationsSnapshot"
				? model.isDestinationsSnapshotRequested || model.isSnapshotRequested
				: Arr.some(s.queryInfo, (info) => info.name === name && info.args !== undefined)
	const given = Rec.filter(values, (value, name) => value !== undefined && enabled(name))
	const rest = Arr.filter(NAMES, (name) => enabled(name) && !(name in given))
	return {
		model,
		given,
		failures: Arr.filterMap(rest, (name) => {
			const failure = failureOf(failedOf(name))
			return failure === null ? Result.failVoid : Result.succeed([name, failure] as const)
		}),
		pending: Arr.filter(rest, (name) => failureOf(failedOf(name)) === null),
	}
}

const propsOf = (options: Given) => {
	const props = hubFixtureProps(ORG, options)
	const context = {
		...props.context,
		requiresSession: options.isSelfHosted !== true,
		pinnedNamespace: options.pinnedNamespace ?? props.context.pinnedNamespace,
	}
	return { ...props, context }
}

/** The hub drawn on the answers' reads, its clock read at `NOW`; a read left unanswered stays pending. */
export const given = (options: Given) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(HubPageNoDeps, propsOf(options))
		const seed = seedOf(s, options)
		s.given(seed.model, seed.given)
		Arr.forEach(seed.failures, ([name, failure]) => {
			if (name !== "rules" && name !== "incidents" && name !== "states" && name !== "destinations")
				s.loadFailed(name, failure)
		})
		Arr.forEach(seed.pending, (name) => {
			s.keepPending(name)
		})
		return s
	})

/** The hub's update on the answers' reads, without a DOM: for what a message sends. */
export const story = (options: Given) =>
	Effect.gen(function* () {
		const s = yield* Story.make(HubPageNoDeps, propsOf(options))
		s.expectExact(ReadHubClock).resolve(
			ReadHubClock,
			Msg.TickedClock({ nowMs: options.model?.nowMs ?? NOW }),
		)
		const seed = seedOf(s, options)
		s.given(seed.model, seed.given)
		Arr.forEach(seed.failures, ([name, failure]) => {
			if (name !== "rules" && name !== "incidents" && name !== "states" && name !== "destinations")
				s.loadFailed(name, failure)
		})
		Arr.forEach(seed.pending, (name) => {
			s.keepPending(name)
		})
		return s
	})

export { run, button, link }
