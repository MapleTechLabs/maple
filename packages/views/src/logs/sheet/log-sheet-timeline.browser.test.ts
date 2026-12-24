import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, String as Str } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import { LogRecord } from "../../kit/logs/log-row-view"
import { fixtureLogs, FIXTURE_ERROR_LOG, FIXTURE_TRACE_LOGS, FIXTURE_TRACE_SPANS } from "../fixtures"
import { ListLogs, ReadTraceSpans } from "../queries"
import { LogSheet } from "./LogSheet"

// Opening another log from the trace timeline by keyboard: focus stays on its row, which becomes
// the current one and scrolls into view.

const layerWith = (traceLogs: ReadonlyArray<LogRecord>) =>
	Layer.mergeAll(
		ListLogs.toLayer(({ request }) =>
			Effect.succeed(request.traceId !== undefined ? traceLogs : fixtureLogs(3, false)),
		),
		ReadTraceSpans.toLayer(() => Effect.succeed(FIXTURE_TRACE_SPANS)),
	)

const HostMessage = UiSchema.TaggedEnum({ Selected: { log: LogRecord } })

const Host = Html.component({ name: "TimelineHost", model: LogRecord, message: HostMessage }).make({
	init: () => FIXTURE_ERROR_LOG,
	update: { Selected: (_, { log }) => log },
	view: (h, log) =>
		LogSheet(h, {
			key: "log-page",
			props: {
				id: "log-page",
				log,
				open: false,
				isPage: true,
				session: "page",
				scope: "org_focus",
				pinnedNamespace: null,
				hasInfra: false,
				timeZone: "UTC",
				canFilter: true,
				logPagePath: null,
				traceHref: (traceId) => `/traces/${traceId}`,
			},
			onEmit: {
				SelectedLog: ({ log: picked }) => HostMessage.Selected({ log: picked }),
				RequestedClose: () => undefined,
				Copied: () => undefined,
				ChoseAttributeFilter: () => undefined,
			},
		}),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	vi.restoreAllMocks()
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
})

const mountWith = (traceLogs: ReadonlyArray<LogRecord>) => {
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(
		Effect.runFork(
			Layer.launch(BrowserHost.mount(Host, {}, root, { head: false })).pipe(
				Effect.provide(layerWith(traceLogs)),
			),
		),
	)
}

const rowOf = (body: string) =>
	vi.waitFor(() =>
		Arr.getUnsafe(
			Arr.filter(Array.from(document.querySelectorAll("button")), (button) =>
				Str.includes(body)(button.textContent),
			),
			0,
		),
	)

test("a timeline row opened from the keyboard keeps focus and is revealed", async () => {
	const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView")
	mountWith(FIXTURE_TRACE_LOGS)
	const row = await rowOf("charging card")
	expect(row.getAttribute("aria-current")).toBeNull()
	row.focus()
	row.click()
	await vi.waitFor(() => expect(row.getAttribute("aria-current")).toBe("true"))
	expect(document.activeElement).toBe(row)
	await vi.waitFor(() => expect(reveal.mock.contexts).toContain(row))
	expect(document.querySelectorAll('button[aria-current="true"]')).toHaveLength(1)
})

test("it keeps focus when the older log added to the timeline leaves it", async () => {
	const newer = Arr.map(["card charged", "receipt sent"], (body, index) => ({
		...FIXTURE_ERROR_LOG,
		body,
		timestamp: `2026-10-01T11:59:0${index}.000Z`,
		exactTimestamp: `2026-10-01 11:59:0${index}.000000000`,
	}))
	mountWith(newer)
	const row = await rowOf("receipt sent")
	const timelineRows = () => row.closest("div")?.parentElement?.querySelectorAll("button").length
	expect(timelineRows()).toBe(3)
	row.focus()
	row.click()
	await vi.waitFor(() => expect(timelineRows()).toBe(2))
	expect(row.isConnected).toBe(true)
	expect(row.getAttribute("aria-current")).toBe("true")
	expect(document.activeElement).toBe(row)
})
