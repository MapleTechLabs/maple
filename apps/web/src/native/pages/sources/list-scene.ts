// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sources list in an HtmlScene on fixture reads, for its scene and grants tests. */
import type { V2Source, V2SourceUsageSummary } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { SOURCES_NOW } from "./fixture-data"
import { listFixtureProps } from "./list-fixtures"
import { SourcesListPageNoDeps } from "./SourcesListPage"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string) => Locator.text(value)
/** Text that equals `value` once trimmed. */
export const exactText = (value: string) => Locator.text(value, { exact: true })
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
export const searchBox = HtmlLocator.label("Search sources")

export type ListGiven = Readonly<{
	/** `null` keeps the read pending. */
	list?: ReadonlyArray<V2Source> | LoadFailure | null
	/** `null` (the default) keeps the volumes pending. */
	usage?: V2SourceUsageSummary | LoadFailure | null
	grants?: ReadonlyArray<Policy.Permission>
	q?: string
}>

const isFailure = <A extends object>(value: A | LoadFailure): value is LoadFailure => "recovery" in value

/** The list on a session holding `grants` (every permission by default), read at the fixtures' clock. */
export const givenList = (options: ListGiven = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			SourcesListPageNoDeps,
			listFixtureProps("org_scene", { grants: options.grants ?? Policy.allPermissions, q: options.q }),
		)
		s.given(
			{ search: options.q ?? "", resuming: null },
			{ grants: options.grants ?? Policy.allPermissions },
		)
		s.loaded("clock", SOURCES_NOW)
		const list = options.list === undefined ? [] : options.list
		if (list === null) s.keepPending("list")
		else if (isFailure(list)) s.loadFailed("list", list)
		else s.loaded("list", list)
		const usage = options.usage ?? null
		if (usage === null) s.keepPending("usage")
		else if (isFailure(usage)) s.loadFailed("usage", usage)
		else s.loaded("usage", usage)
		return s
	})
