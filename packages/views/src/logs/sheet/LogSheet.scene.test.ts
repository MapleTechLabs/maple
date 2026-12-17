// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sheet's meta strip names the instrumentation scope that emitted the log, when it has one.
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { FIXTURE_ERROR_LOG, FIXTURE_EVENT_LOG } from "../fixtures"
import { LogSheet, type LogSheetProps } from "./LogSheet"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const propsOf = (log: LogSheetProps["log"]): LogSheetProps => ({
	id: "log-detail",
	log,
	open: true,
	isPage: false,
	session: "s1",
	scope: "org_parity",
	pinnedNamespace: null,
	hasInfra: false,
	timeZone: "UTC",
	canFilter: true,
	logPagePath: "/logs/",
	traceHref: (traceId) => `/traces/${traceId}`,
})

/** The meta strip's copyable values as they read: the scope is the one that starts "scope:". */
const scopeLines = (s: { all: (locator: Locator.Locator) => ReadonlyArray<Locator.Node> }) =>
	Arr.filter(
		Arr.map(s.all(Locator.attr("title", "Click to copy")), Locator.textOf),
		Str.startsWith("scope:"),
	)

describe("log sheet instrumentation scope", () => {
	it("shows the scope and its version", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						LogSheet,
						propsOf({
							...FIXTURE_ERROR_LOG,
							scopeName: "checkout.payments",
							scopeVersion: "2.3.1",
						}),
					)
					expect(scopeLines(s)).toEqual(["scope:checkout.payments 2.3.1"])
				}),
			),
		).resolves.toBeUndefined())

	it("shows the scope alone when it carries no version, and no line when the log names none", () =>
		expect(
			run(
				Effect.gen(function* () {
					const named = yield* HtmlScene.make(
						LogSheet,
						propsOf({ ...FIXTURE_ERROR_LOG, scopeName: "checkout.payments", scopeVersion: "" }),
					)
					expect(scopeLines(named)).toEqual(["scope:checkout.payments"])
					const unnamed = yield* HtmlScene.make(
						LogSheet,
						propsOf({ ...FIXTURE_ERROR_LOG, scopeName: "", scopeVersion: "" }),
					)
					expect(scopeLines(unnamed)).toEqual([])
				}),
			),
		).resolves.toBeUndefined())
})

const text = Locator.text

describe("log sheet event name, observed time and dropped attributes", () => {
	it("names the event, the delay before the pipeline saw it and what the SDK dropped", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(LogSheet, propsOf(FIXTURE_EVENT_LOG))
					s.expect(text("event:checkout.order.placed"))
						.toExist()
						.expect(text("observed 4.20s later"))
						.toExist()
						.expect(text("3 attributes dropped"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("reads the event name from the attribute on a row the list read built", () =>
		expect(
			run(
				Effect.gen(function* () {
					const { eventName: _, ...listRow } = FIXTURE_EVENT_LOG
					const s = yield* HtmlScene.make(LogSheet, propsOf(listRow))
					s.expect(text("event:checkout.order.placed")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("draws nothing for an ordinary log, an equal observed time, 0 dropped or unknown values", () =>
		expect(
			run(
				Effect.gen(function* () {
					const same = yield* HtmlScene.make(
						LogSheet,
						propsOf({
							...FIXTURE_ERROR_LOG,
							eventName: "",
							observedTimestamp: FIXTURE_ERROR_LOG.exactTimestamp,
							droppedAttributesCount: 0,
						}),
					)
					same.expect(text("event:"))
						.toBeAbsent()
						.expect(text("observed"))
						.toBeAbsent()
						.expect(text("dropped"))
						.toBeAbsent()
					// A row from before the columns: the fields are absent, which is unknown.
					const unknown = yield* HtmlScene.make(LogSheet, propsOf(FIXTURE_ERROR_LOG))
					unknown.expect(text("observed")).toBeAbsent().expect(text("dropped")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
