// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local errors page and its cards, as the Foldkit `page/errors/errors.scene.test.ts` drove
// them: the reads in the minute's window, presence on an empty list, a card opening to its
// traces (asked for once), the root's clock, filters and Refresh.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { Navigate, RefetchedInPlace, RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import { CompleteErrorsReloadSpin, LocalErrorsMessage, RefreshErrors } from "./def"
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
	it("entry asks for the summary, the types and the facets in the minute's window", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("service=checkout&root=1")
				const args = { ...ARGS, service: "checkout", rootOnly: true }
				assert.deepStrictEqual(argsOf(s, "summary"), args)
				assert.deepStrictEqual(argsOf(s, "byType"), args)
				assert.deepStrictEqual(argsOf(s, "facets"), args)
				s.keepPending("summary").keepPending("byType").keepPending("facets")
			}),
		))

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

	it("a filter toggles in the hash, replacing the entry; Clear drops every filter", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("service=checkout&root=1")
				s.keepPending("summary").keepPending("byType").keepPending("facets")
				s.click(HtmlLocator.role("button", { name: "Clear all" })).expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, { hash: "#/errors", isReplace: true })
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("Refresh reads the clock again, refetches the reads and tells the root", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("summary").keepPending("byType").keepPending("facets")
				s.click(HtmlLocator.role("button", { name: "Reload" })).expectExact(
					RefreshErrors,
					RefetchedInPlace,
					CompleteErrorsReloadSpin,
				)
				assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
				s.resolve(RefreshErrors, Component.noop)
				s.resolve(RefetchedInPlace, Component.noop)
				s.resolve(CompleteErrorsReloadSpin, LocalErrorsMessage.CompletedReloadSpin({ version: 1 }))
				s.keepPending("window")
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

	it("last seen reads the page's clock", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ErrorTypeCard, cardProps(TEST_NOW_MS + 20 * 60_000))
				assert.strictEqual(argsOf(s, "traces"), undefined)
				s.expect(Locator.text("20m ago")).toExist()
			}),
		))
})
