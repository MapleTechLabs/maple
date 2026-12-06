// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources/new` in an HtmlScene or a Story on fixture reads, for its scene and grants tests. */
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import type { V2Source } from "@maple/domain/http/v2"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { connectImpl } from "./ConnectPage"
import { connectFixtureProps } from "./connect-fixtures"
import type { ConnectCase } from "./connect-states"
import { ConnectDef } from "./def"
import { ConnectMessage, ScrollFlowToTop } from "./messages"

export const ConnectPageUnderTest = ConnectDef.make(connectImpl)

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string) => Locator.text(value)
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
/** A trail step by its text ("Named (done)" reads its state too); `current` marks the step on screen. */
export const step = (name: string, current = false) => {
	const items = current
		? Locator.and(Locator.tag("li"), Locator.attr("aria-current", "step"))
		: Locator.tag("li")
	return Locator.make(`trail step "${name}"${current ? " (current)" : ""}`, (root) =>
		Arr.filter(Locator.all(root, items), (node) => Str.trim(Locator.textOf(node)) === name),
	)
}

export type ConnectGiven = Pick<ConnectCase, "platform" | "integration" | "host"> &
	Readonly<{
		/** A session holding these; absent, self-hosted (every permission, no session read). */
		grants?: ReadonlyArray<Policy.Permission>
		/** The sources list; absent stays pending. */
		list?: ReadonlyArray<V2Source>
		/** The org's `dataSources` flag (read only with a session); absent stays pending. */
		hasDataSources?: boolean
	}>

const propsOf = (given: ConnectGiven) =>
	connectFixtureProps("org_scene", {
		...(given.platform !== undefined && { platform: given.platform }),
		...(given.integration !== undefined && { integration: given.integration }),
		...(given.host !== undefined && { host: given.host }),
		...(given.grants !== undefined && { grants: "member" }),
	})

/** The page's reads, by the names its definition gives them. */
const READS = [
	"grants",
	"list",
	"created",
	"clock",
	"cloudflare",
	"railway",
	"vercel",
	"planetscale",
	"planetscaleDatabases",
	"gcp",
	"aws",
	"supabase",
	"linear",
	"github",
	"searchConsole",
	"fleet",
	"chat",
	"scrapeTargets",
	"dataSourcesFlag",
	"dataSources",
] as const

/** The reads out at their current args. */
const activeReads = (info: ReadonlyArray<Readonly<{ name: string; args: unknown }>>) =>
	Arr.filter(READS, (name) => Arr.some(info, (entry) => entry.name === name && entry.args !== undefined))

/**
 * The page's own reads answered as `given` has them (every other read stays pending), and the scroll
 * its entry asks for settled.
 */
export const givenPage = (given: ConnectGiven = {}) =>
	Effect.map(HtmlScene.make(ConnectPageUnderTest, propsOf(given)), (s) => {
		s.resolve(ScrollFlowToTop, ConnectMessage.Noop())
		Arr.forEach(activeReads(s.queryInfo), (name) => {
			if (name === "grants" && given.grants !== undefined) s.loaded("grants", given.grants)
			else if (name === "list" && given.list !== undefined) s.loaded("list", given.list)
			else if (name === "dataSourcesFlag" && given.hasDataSources !== undefined)
				s.loaded("dataSourcesFlag", given.hasDataSources)
			else s.keepPending(name)
		})
		return s
	})

/** The same, as a Story: for what the page sends and holds rather than what it draws. */
export const storyPage = (given: ConnectGiven = {}) =>
	Effect.map(Story.make(ConnectPageUnderTest, propsOf(given)), (s) => {
		s.resolve(ScrollFlowToTop, ConnectMessage.Noop())
		Arr.forEach(activeReads(s.queryInfo), (name) => {
			if (name === "grants" && given.grants !== undefined) s.loaded("grants", given.grants)
			else if (name === "list" && given.list !== undefined) s.loaded("list", given.list)
			else if (name === "dataSourcesFlag" && given.hasDataSources !== undefined)
				s.loaded("dataSourcesFlag", given.hasDataSources)
			else s.keepPending(name)
		})
		return s
	})
