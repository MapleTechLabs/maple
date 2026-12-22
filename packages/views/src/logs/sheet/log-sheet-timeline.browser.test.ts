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

const layer = Layer.mergeAll(
	ListLogs.toLayer(({ request }) =>
		Effect.succeed(request.traceId !== undefined ? FIXTURE_TRACE_LOGS : fixtureLogs(3, false)),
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

test("a timeline row opened from the keyboard keeps focus and is revealed", async () => {
	const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView")
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(
		Effect.runFork(
			Layer.launch(BrowserHost.mount(Host, {}, root, { head: false })).pipe(Effect.provide(layer)),
		),
	)
	const row = await vi.waitFor(() =>
		Arr.getUnsafe(
			Arr.filter(Array.from(document.querySelectorAll("button")), (button) =>
				Str.includes("charging card")(button.textContent),
			),
			0,
		),
	)
	expect(row.getAttribute("aria-current")).toBeNull()
	row.focus()
	row.click()
	await vi.waitFor(() => expect(row.getAttribute("aria-current")).toBe("true"))
	expect(document.activeElement).toBe(row)
	await vi.waitFor(() => expect(reveal.mock.contexts).toContain(row))
	expect(document.querySelectorAll('button[aria-current="true"]')).toHaveLength(1)
})
