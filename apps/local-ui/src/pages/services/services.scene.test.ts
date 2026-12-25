// The Local services page, as the Foldkit `page/services/services.scene.test.ts` drove it: one
// catalog read unfiltered, a second for the facets under a filter, a facet click in the hash,
// and presence on an empty catalog.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Effect, type Scope } from "effect"
import { assert, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"
import { Navigate, RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import { LocalServicesMessage } from "./def"
import { servicesProps } from "./fixtures"
import { LocalServicesPageNoDeps } from "./LocalServicesPage"
import { FIXTURE_CATALOG } from "./services-data"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ANCHOR_MS = snapToMinute(TEST_NOW_MS)
const BOUNDS = boundsForRange("1h", ANCHOR_MS)

const opened = (search = "", tracesPresence?: PresenceState) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalServicesPageNoDeps, servicesProps(search, tracesPresence))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		return s
	})

it("local services", async () => {
	// rows render and a facet click filters the hash
	await scene(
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
	)

	// an empty catalog asks for signal presence and renders the on-ramp
	await scene(
		Effect.gen(function* () {
			const s = yield* opened("", { status: "absent", lastSeenMs: null })
			s.loaded("catalog", []).loaded("unfiltered", [])
			s.subscription(`services-empty|${ANCHOR_MS}|||`, LocalServicesMessage.SettledEmpty())
			s.expectExact(RequestPresence)
			assert.strictEqual(s.pending[0]?.command.name, RequestPresence.key)
			s.resolve(RequestPresence, Component.noop)
			s.expect(Locator.text("No services yet")).toExist()
		}),
	)

	// a failed filter read says so instead of offering no environments
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.loaded("catalog", FIXTURE_CATALOG).loadFailed("unfiltered", toLoadFailure(new Error("boom")))
			s.expect(Locator.text("Couldn't load filters")).toExist()
			s.expect(Locator.text("checkout")).toExist()
		}),
	)

	// clearing the filters clears the search box with them
	await scene(
		Effect.gen(function* () {
			const s = yield* opened("q=checkout")
			s.keepPending("catalog").keepPending("unfiltered")
			s.expect(Locator.attr("id", "services-search")).toHaveValue("checkout")
			s.props(servicesProps())
			s.expect(Locator.attr("id", "services-search")).toHaveValue("")
		}),
	)
})
