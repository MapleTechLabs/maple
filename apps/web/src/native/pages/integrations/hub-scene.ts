// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The integrations hub in an HtmlScene on fixture reads, for its scene and grants tests. */
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import type { HubFilter } from "../../../page/integrations/catalog"
import { initDetail } from "./detail/connect-flow"
import { INTEGRATIONS_NOW } from "./fixture-data"
import { hubFixtureProps } from "./hub-fixtures"
import type { StatusAnswers } from "./hub-states"
import { IntegrationsHubPageNoDeps } from "./IntegrationsHubPage"
import { STATUS_QUERY } from "./hub-messages"
import { Array as Arr, Record as Rec } from "effect"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string) => Locator.text(value)
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

export type HubGiven = Readonly<{
	statuses: StatusAnswers
	grants?: ReadonlyArray<Policy.Permission>
	hasDataSources?: boolean
	filter?: HubFilter
	/** `?integration=`: the detail view of that integration. */
	integration?: string
}>

/** The hub on a session holding `grants` (every permission by default), its reads as `statuses` has them. */
export const givenHub = (options: HubGiven) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(IntegrationsHubPageNoDeps, {
			...hubFixtureProps("org_scene", { statuses: options.statuses, grants: Policy.allPermissions }),
			search: options.integration === undefined ? {} : { integration: options.integration },
		})
		s.given({ filter: options.filter ?? "all", hasReadSearch: true, ...initDetail() })
		s.loaded("clock", INTEGRATIONS_NOW)
		s.loaded("grants", options.grants ?? Policy.allPermissions)
		s.loaded("dataSourcesFlag", options.hasDataSources ?? true)
		s.keepPending("customer")
		Arr.forEach(Rec.keys(STATUS_QUERY), (name) => {
			const answer = options.statuses[name]
			// Behind the flag the data sources query is off: nothing to answer.
			if (name === "dataSources" && options.hasDataSources === false) return
			if (answer === undefined) s.keepPending(name)
			else if ("ok" in answer) s.loaded(name, answer.ok)
			else s.loadFailed(name, answer.failed)
		})
		return s
	})

/** The page as a Story (messages sent directly), entered with its `init`, its reads answered as in `givenHub`. */
export const givenHubStory = (options: HubGiven) =>
	Effect.gen(function* () {
		const s = yield* Story.make(IntegrationsHubPageNoDeps, {
			...hubFixtureProps("org_scene", { statuses: options.statuses, grants: Policy.allPermissions }),
			search: options.integration === undefined ? {} : { integration: options.integration },
		})
		s.loaded("clock", INTEGRATIONS_NOW)
		s.loaded("grants", options.grants ?? Policy.allPermissions)
		s.loaded("dataSourcesFlag", options.hasDataSources ?? true)
		s.keepPending("customer")
		Arr.forEach(Rec.keys(STATUS_QUERY), (name) => {
			const answer = options.statuses[name]
			if (name === "dataSources" && options.hasDataSources === false) return
			if (answer === undefined) s.keepPending(name)
			else if ("ok" in answer) s.loaded(name, answer.ok)
			else s.loadFailed(name, answer.failed)
		})
		return s
	})
