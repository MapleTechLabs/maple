// @effect-diagnostics experimentalApiUsage:off
import { BrowserHost } from "@effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, Order, Schema, String as Str } from "effect"
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest"
import { awaitHighlighter } from "../../lib/highlight"
import { FIXTURE_ERROR_LOG, FIXTURE_TRACE_LOGS, FIXTURE_TRACE_SPANS, fixtureLogs } from "../fixtures"
import { ListLogs, ReadTraceSpans } from "../queries"
import { LogSheet, type LogSheetProps } from "./LogSheet"

// The open sheet on its Raw tab over a log whose body is a large JSON document, expanded in the
// hero. Hovering the meta strip's copy control moves the sheet's tooltip: the highlighted hero and
// payload must stay as they are, and the step is timed (`HOVER_MS` in the output).

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A JSON body of about 90k characters: re-indented it fills most of the display cap. */
const BIG_BODY = encodeJson(
	Arr.map(Arr.range(1, 700), (index) => ({
		id: index,
		route: `/api/v2/orders/${index}/items`,
		status: index % 7 === 0 ? "failed" : "ok",
		tags: ["checkout", "eu-central-1", `shard-${index % 16}`],
	})),
)

const LOG = { ...FIXTURE_ERROR_LOG, body: BIG_BODY }

const layer = Layer.mergeAll(
	ListLogs.toLayer(({ request }) =>
		Effect.succeed(request.traceId !== undefined ? FIXTURE_TRACE_LOGS : fixtureLogs(3, false)),
	),
	ReadTraceSpans.toLayer(() => Effect.succeed(FIXTURE_TRACE_SPANS)),
)

const props: LogSheetProps = {
	id: "log-detail",
	log: LOG,
	open: true,
	isPage: false,
	session: "s1",
	scope: "org_bench",
	pinnedNamespace: null,
	hasInfra: false,
	timeZone: "UTC",
	canFilter: true,
	logPagePath: "/logs/",
	traceHref: (traceId) => `/traces/${traceId}`,
	initialTab: "raw",
}

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

beforeAll(() => Effect.runPromise(awaitHighlighter))

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
})

/** Resolves once the scheduler has run everything queued ahead of a background task. */
const idle = () =>
	new Promise<void>((resolve) => {
		setTimeout(() => {
			void globalThis.scheduler.postTask(() => resolve(), { priority: "background" })
		}, 0)
	})

const hover = async (trigger: Element) => {
	const started = performance.now()
	trigger.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false }))
	await idle()
	trigger.dispatchEvent(new PointerEvent("pointerleave", { bubbles: false }))
	await idle()
	return performance.now() - started
}

describe("log sheet hover over a large body", () => {
	test("a hover leaves the highlighted hero and payload untouched", async () => {
		const root = document.createElement("div")
		document.body.append(root)
		launched.push(
			Effect.runFork(
				Layer.launch(BrowserHost.mount(LogSheet, props, root, { head: false })).pipe(
					Effect.provide(layer),
				),
			),
		)
		await vi.waitFor(() => expect(document.querySelector('[data-slot="log-message"]')).not.toBeNull())
		const showFull = Arr.findFirst(Array.from(document.querySelectorAll("button")), (button) =>
			Str.includes("Show full message")(button.textContent),
		)
		showFull.pipe((found) => (found._tag === "Some" ? found.value.click() : undefined))
		await vi.waitFor(() =>
			expect(
				document.querySelector('[data-slot="log-message"] code')?.textContent.length ?? 0,
			).toBeGreaterThan(80_000),
		)
		await idle()
		const trigger = document.getElementById("log-detail-copy-json")
		expect(trigger).not.toBeNull()
		if (trigger === null) return
		const codes = Array.from(document.querySelectorAll("pre code"))
		const mutations: Array<MutationRecord> = []
		const observer = new MutationObserver((records) => mutations.push(...records))
		Arr.forEach(codes, (code) =>
			observer.observe(code, { subtree: true, childList: true, characterData: true }),
		)
		await hover(trigger)
		const timings = await Effect.runPromise(
			Effect.forEach(Arr.range(1, 10), () => Effect.promise(() => hover(trigger))),
		)
		observer.disconnect()
		const sorted = Arr.sort(timings, Order.Number)
		console.info(
			`HOVER_MS median=${(sorted[5] ?? 0).toFixed(1)} max=${(sorted[9] ?? 0).toFixed(1)} codeChars=${Arr.join(
				Arr.map(codes, (code) => String(code.textContent.length)),
				"+",
			)}`,
		)
		expect(mutations).toEqual([])
		// A rebuilt `code` element mutates its parent, which the observer does not watch.
		expect(Array.from(document.querySelectorAll("pre code"))).toEqual(codes)
		Arr.forEach(Array.from(document.querySelectorAll("pre code")), (code, i) =>
			expect(code).toBe(codes[i]),
		)
	})
})
