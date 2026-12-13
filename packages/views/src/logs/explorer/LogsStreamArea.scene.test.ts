// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The logs stream area under a Reload: the host's window moves on, the list keeps its answer while
// the new one is read, and the shown rows are not built again until it lands.
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ReadRememberedFilterSections } from "../../kit/filters/FilterSections"
import { Menu, MenuEvents } from "../../kit/Menu"
import { FIXTURE_WINDOW, fixtureLog } from "../fixtures"
import {
	DownloadLogs,
	LogsStreamArea,
	LogsStreamAreaEvents,
	LogsStreamAreaMessage,
	ReadLogsPreferences,
} from "./LogsStreamArea"

// Each row's view links its log page once, as it is built: counting the links counts the rows built.
const builtRows = { count: 0 }
const countingLogHref = (logKey: string): string => {
	builtRows.count++
	return `/logs/${logKey}`
}

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const LOGS = Arr.map(Arr.range(1, 30), (i) => fixtureLog(i))
const LATER_WINDOW = { startTime: "2026-10-01 00:05:00", endTime: "2026-10-01 12:05:00" }

const props = {
	scope: "org_parity",
	query: {},
	window: FIXTURE_WINDOW,
	pinnedNamespace: null,
	timeZone: "UTC",
	id: "logs",
	links: { trace: (traceId: string) => `/traces/${traceId}`, log: Option.some(countingLogHref) },
	selectedIndex: null,
	latestKey: "0",
	showsEmpty: false,
}

describe("logs stream area reload", () => {
	it("a reload's new window keeps the shown rows, busy, until the new answer rebuilds them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(LogsStreamArea, props, {
						elements: Html,
						slots: () => ({}),
					})
					s.resolve(
						ReadLogsPreferences,
						LogsStreamAreaMessage.CompletedReadPreferences({
							wrap: false,
							density: "compact",
							locale: "en-US",
						}),
					)
					s.resolve(
						ReadRememberedFilterSections,
						LogsStreamAreaMessage.CompletedReadRememberedSections({ remembered: {} }),
					)
					s.loaded("features", { hasPatterns: false }).keepPending("attributeKeys")
					s.loaded("list", [{ logs: LOGS, cursor: null }]).emitted(
						LogsStreamAreaEvents.SettledMainRead({ isEmpty: false }),
					)
					const before = builtRows.count
					assert.isAtLeast(before, LOGS.length)

					// Reload: the host resolves the window again, a little later.
					s.props((current) => ({ ...current, window: LATER_WINDOW }))
					s.expect(Locator.attr("aria-busy", "true")).toExist()
					assert.strictEqual(builtRows.count, before)

					// The new answer lands: the rows are built from it.
					s.loaded("list", [{ logs: LOGS, cursor: null }])
						.emitted(LogsStreamAreaEvents.SettledMainRead({ isEmpty: false }))
						.keepPending("attributeKeys")
					assert.isAbove(builtRows.count, before)
				}),
			),
		).resolves.toBeUndefined())
})

describe("logs stream area export", () => {
	it("a pick in the Export menu saves the loaded rows in that format, and nothing else does", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(LogsStreamArea, props, {
						elements: Html,
						slots: () => ({}),
					})
					s.resolve(
						ReadLogsPreferences,
						LogsStreamAreaMessage.CompletedReadPreferences({
							wrap: false,
							density: "compact",
							locale: "en-US",
						}),
					)
					s.resolve(
						ReadRememberedFilterSections,
						LogsStreamAreaMessage.CompletedReadRememberedSections({ remembered: {} }),
					)
					s.loaded("features", { hasPatterns: false }).keepPending("attributeKeys")
					s.loaded("list", [{ logs: LOGS, cursor: null }]).emitted(
						LogsStreamAreaEvents.SettledMainRead({ isEmpty: false }),
					)
					const saves = () =>
						Arr.filter(s.pending, (entry) => entry.command.name === DownloadLogs.name)
					// A format the menu does not offer saves nothing.
					s.childEmit(Menu, "logs-export-menu", MenuEvents.SelectedItem({ value: "xml" }))
					assert.lengthOf(saves(), 0)
					s.childEmit(Menu, "logs-export-menu", MenuEvents.SelectedItem({ value: "json" }))
					assert.deepStrictEqual(
						Arr.map(saves(), (entry) => entry.command.args),
						[{ format: "json", logs: LOGS }],
					)
					s.resolve(DownloadLogs, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
