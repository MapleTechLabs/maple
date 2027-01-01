// The Local errors page and its cards, as the Foldkit `page/errors/errors.scene.test.ts` drove
// them: the reads in the minute's window, presence on an empty list, a card opening to its
// traces (asked for once), the root's clock, filters and Refresh.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"
import { RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"

import { ErrorTypeCard } from "./ErrorTypeCard"
import { FIXTURE_ERROR_TRACES, FIXTURE_TYPE_ERROR } from "./errors-data"
import { errorsProps } from "./fixtures"
import { LocalErrorsPageNoDeps } from "./LocalErrorsPage"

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

/** The page at `#/errors?<search>`, its sections read and its window answered. */
const opened = (search = "") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalErrorsPageNoDeps, errorsProps(search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		return s
	})

const ROW = FIXTURE_TYPE_ERROR
const ARGS = { service: null, env: null, rootOnly: false, ...BOUNDS, apiBase: "" }

describe("local errors", () => {
	it("no errors asks the root for the traces presence", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("summary").keepPending("facets")
				s.loaded("byType", []).expectExact(RequestPresence)
				assert.strictEqual(s.pending[0]?.command.name, RequestPresence.key)
				s.resolve(RequestPresence, Component.noop)
				s.expect(Locator.text("No errors in this window")).toExist()
			}),
		))

	it("says the list is cut once it holds as many types as it reads", () =>
		scene(
			Effect.gen(function* () {
				const note = Locator.text("Showing the 50 most frequent error types.")
				const types = Arr.makeBy(50, (index) => ({ ...ROW, fingerprintHash: String(index) }))
				const s = yield* opened()
				s.keepPending("summary").keepPending("facets").loaded("byType", types)
				s.expect(note).toExist()
				const t = yield* opened()
				t.keepPending("summary").keepPending("facets").loaded("byType", Arr.take(types, 49))
				t.expect(note).toBeAbsent()
				assert.isEmpty(t.pending)
			}),
		))

	it("surfaces summary and facets failures instead of rendering 0 errors", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				const failure = toLoadFailure(new Error("boom"))
				s.loadFailed("summary", failure)
				s.loadFailed("facets", failure)
				s.keepPending("byType")
				s.expect(Locator.text("Couldn't load error summary")).toExist()
				s.expect(Locator.text("Couldn't load filters")).toExist()
				s.expect(Locator.text("affected traces")).toBeAbsent()
				assert.isEmpty(s.pending)
			}),
		))
})

describe("local error type card", () => {
	const cardProps = (nowMs = TEST_NOW_MS) => ({
		row: ROW,
		search: "range=1h",
		args: ARGS,
		nowMs,
		timeZone: "UTC",
	})

	it("opens to its traces, asked for once, and closing keeps them", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ErrorTypeCard, cardProps())
				assert.strictEqual(argsOf(s, "traces"), undefined)
				const header = HtmlLocator.role("button", { name: /TypeError/ })
				s.click(header)
				assert.deepStrictEqual(argsOf(s, "traces"), {
					fingerprintHash: ROW.fingerprintHash,
					...ARGS,
				})
				s.expect(header).toHaveAttribute("aria-expanded", "true")
				s.loaded("traces", FIXTURE_ERROR_TRACES)
				s.expect(HtmlLocator.role("link", { name: /charge card/ })).toHaveAttribute(
					"href",
					"#/traces/4bf92f3577b34da6a3ce929d0e0e4736?range=1h&spanId=00f067aa0ba902b7",
				)
				s.click(header)
				assert.strictEqual(argsOf(s, "traces"), undefined)
			}),
		))
})
