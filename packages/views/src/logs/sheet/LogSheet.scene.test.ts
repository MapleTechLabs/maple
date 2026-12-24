// The sheet's meta strip names the instrumentation scope that emitted the log, when it has one.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { FIXTURE_ERROR_LOG, FIXTURE_EVENT_LOG, FIXTURE_TRACE_LOGS } from "../fixtures"
import { LogSheet, LogSheetEvents, type LogSheetProps, traceLogsOf } from "./LogSheet"
import { RevealTimelineRow } from "./LogSheetView"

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

it("log sheet instrumentation scope", async () => {
	// shows the scope and its version
	await expect(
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
	).resolves.toBeUndefined()

	// shows the scope alone when it carries no version, and no line when the log names none
	await expect(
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
	).resolves.toBeUndefined()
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

	it("closes the sheet on plain left-click of the trace badge, and keeps it open on modifier-click", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(LogSheet, propsOf(FIXTURE_ERROR_LOG))
					const traceLink = Locator.attr("title", `View trace ${FIXTURE_ERROR_LOG.traceId ?? ""}`)
					const CLICK = {
						button: 0,
						x: 0,
						y: 0,
						shift: false,
						ctrl: false,
						meta: false,
						alt: false,
						pointerId: 1,
						pointerType: "mouse",
					}
					s.fire(traceLink, "click", { ...CLICK, meta: true })
						.expectIgnored()
						.fire(traceLink, "click", CLICK)
						.emitted(LogSheetEvents.RequestedClose())
				}),
			),
		).resolves.toBeUndefined())
})

it("opens another log of the trace from a real button, and marks the current one", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(LogSheet, { ...propsOf(FIXTURE_ERROR_LOG), isPage: true })
				const other = Arr.getUnsafe(FIXTURE_TRACE_LOGS, 0)
				s.keepPending("traceSpans").keepPending("contextBefore").keepPending("contextAfter")
				s.loaded("traceLogs", FIXTURE_TRACE_LOGS)
					.expectMount(RevealTimelineRow({}))
					.expect(Locator.attr("aria-current", "true"))
					.toExist()
					.click(HtmlLocator.role("button", { name: /charging card/ }))
					.emitted(LogSheetEvents.SelectedLog({ log: other }))
			}),
		),
	).resolves.toBeUndefined())

it("keeps the open log on a timeline whose newest logs leave it out", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(LogSheet, { ...propsOf(FIXTURE_ERROR_LOG), isPage: true })
				const newer = Arr.filter(FIXTURE_TRACE_LOGS, (log) => log.body !== FIXTURE_ERROR_LOG.body)
				s.keepPending("traceSpans").keepPending("contextBefore").keepPending("contextAfter")
				s.loaded("traceLogs", newer)
					.expectMount(RevealTimelineRow({}))
					.expect(Locator.attr("aria-current", "true"))
					.toExist()
					// The count beside the title is of the rows drawn, the added log with them.
					.expect(
						HtmlLocator.role("heading", {
							name: new RegExp(`^Trace Timeline\\s*${newer.length + 1}$`),
						}),
					)
					.toExist()
			}),
		),
	).resolves.toBeUndefined())

it("holds a trace's rows while another of its logs loads, never another trace's", () => {
	const held = AsyncResult.success(FIXTURE_TRACE_LOGS, { waiting: true })
	expect(traceLogsOf(held, FIXTURE_ERROR_LOG)).toBe(held)
	expect(traceLogsOf(held, { ...FIXTURE_ERROR_LOG, traceId: undefined })._tag).toBe("Initial")
})
