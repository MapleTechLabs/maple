// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local services page, as the Foldkit `page/services/services.scene.test.ts` drove it: one
// catalog read unfiltered, a second for the facets under a filter, a facet click in the hash,
// and presence on an empty catalog.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { Navigate, RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import { LocalServicesMessage } from "./def"
import { servicesProps } from "./fixtures"
import { LocalServicesPageNoDeps } from "./LocalServicesPage"
import { FIXTURE_CATALOG } from "./services-data"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const ANCHOR_MS = snapToMinute(TEST_NOW_MS)
const BOUNDS = boundsForRange("1h", ANCHOR_MS)
const UNFILTERED = { env: null, ns: null, ...BOUNDS, apiBase: "" }

const opened = (search = "", tracesPresence?: PresenceState) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalServicesPageNoDeps, servicesProps(search, tracesPresence))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		return s
	})

describe("local services", () => {
	it("unfiltered, the rows and the facets read one catalog key", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				assert.deepStrictEqual(argsOf(s, "catalog"), UNFILTERED)
				assert.deepStrictEqual(argsOf(s, "unfiltered"), UNFILTERED)
				s.keepPending("catalog").keepPending("unfiltered")
			}),
		))

	it("a filter adds the unfiltered catalog for the facets", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("env=production")
				assert.deepStrictEqual(argsOf(s, "catalog"), { ...UNFILTERED, env: "production" })
				assert.deepStrictEqual(argsOf(s, "unfiltered"), UNFILTERED)
				s.keepPending("catalog").keepPending("unfiltered")
			}),
		))

	it("rows render and a facet click filters the hash", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("catalog", FIXTURE_CATALOG).loaded("unfiltered", FIXTURE_CATALOG)
				s.expect(Locator.text("checkout")).toExist()
				s.click(HtmlLocator.role("checkbox", { name: "staging" })).expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					hash: "#/services?env=staging",
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("an empty catalog asks for signal presence and renders the on-ramp", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("", { status: "absent", lastSeenMs: null })
				s.loaded("catalog", []).loaded("unfiltered", [])
				s.subscription(`services-empty|${ANCHOR_MS}|||`, LocalServicesMessage.SettledEmpty())
				s.expectExact(RequestPresence)
				assert.strictEqual(s.pending[0]?.command.name, RequestPresence.key)
				s.resolve(RequestPresence, Component.noop)
				s.expect(Locator.text("No services yet")).toExist()
			}),
		))
})
