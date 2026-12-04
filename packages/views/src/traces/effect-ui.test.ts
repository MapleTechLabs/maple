import { Array as Arr, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import { commandEnding, effectUiSpan, effectUiStory, parseNames, sourceMark } from "./effect-ui"
import { getCloudPlatform } from "./span-panel/platform"
import { spanTech } from "./waterfall/tech"

// Attributes as `@maple-dev/effect-sdk/effect-ui` exports them, stringified by the warehouse.
const command = {
	"maple.effect_ui.path": "/OrdersPage/OrderRow",
	"maple.effect_ui.command.mode": "switch",
	"maple.effect_ui.message": "ClickedSave",
	"maple.effect_ui.arg.orderId": "ord_42",
	"maple.effect_ui.arg.note": "[redacted]",
}
const query = { "maple.effect_ui.query.trigger": "invalidation", "maple.effect_ui.query.restart": "true" }
const slowUpdate = {
	"maple.effect_ui.phase": "Update",
	"maple.effect_ui.duration_ms": "41.5",
	"maple.effect_ui.threshold_ms": "16",
	"maple.effect_ui.component": "OrderRow",
	"maple.effect_ui.path": "/OrdersPage/OrderRow",
	"maple.effect_ui.message": "ChangedFilter",
}
const pageload = {
	"url.path": "/orders/ord_42",
	"maple.pageload.response_end_ms": "180",
	"maple.pageload.init_ms": "420",
}

const fields = (platform: ReturnType<typeof getCloudPlatform>) =>
	Rec.fromEntries(
		Arr.map(platform?.fields ?? [], (field) => [field.label, field.display ?? field.value] as const),
	)

describe("effectUiSpan", () => {
	test("a Command names the message that issued it, its component and its args in key order", () => {
		expect(effectUiSpan("SaveOrder", command)).toMatchObject({
			kind: "command",
			message: "ClickedSave",
			mode: "switch",
			component: "OrderRow",
			path: "/OrdersPage/OrderRow",
			args: [
				["note", "[redacted]"],
				["orderId", "ord_42"],
			],
		})
	})

	test("a navigation needs both its name shape and a path, so a span merely named `navigate x` is not one", () => {
		expect(effectUiSpan("pageload OrderDetail", pageload)).toMatchObject({
			kind: "navigation",
			navigation: "pageload",
			route: "OrderDetail",
			responseEndMs: 180,
			appStartMs: 420,
		})
		expect(effectUiSpan("navigate OrderDetail", {})).toBeNull()
		expect(effectUiSpan("GET /orders", { "http.request.method": "GET" })).toBeNull()
	})
})

describe("waterfall marks", () => {
	test("each Effect UI span kind gets its own mark and says what started it", () => {
		expect(spanTech(command, "SaveOrder")).toMatchObject({
			icon: "CursorPointerIcon",
			label: "Effect UI command · from ClickedSave",
		})
		expect(spanTech(query, "orders")).toMatchObject({ label: "Effect UI query · Invalidated" })
		expect(spanTech(slowUpdate, "effect_ui.update")).toMatchObject({ label: "Slow update · OrderRow" })
		expect(spanTech(pageload, "pageload OrderDetail")).toMatchObject({
			label: "Page load · /orders/ord_42",
		})
	})

	test("a system the span called wins over the Effect UI query that made the call", () => {
		expect(spanTech({ ...query, "db.system.name": "postgresql" }, "orders")).toMatchObject({
			label: "PostgreSQL",
		})
	})
})

describe("span panel", () => {
	test("a Command shows its issuing message, mode, path and args; a mount-issued one reads as the mount", () => {
		const platform = getCloudPlatform(command, "SaveOrder")
		expect(platform?.label).toBe("Effect UI command")
		expect(fields(platform)).toEqual({
			"Issued by": "ClickedSave",
			Component: "OrderRow",
			Mode: "switch",
			Path: "/OrdersPage/OrderRow",
			"Arg · note": "[redacted]",
			"Arg · orderId": "ord_42",
		})
		expect(
			fields(getCloudPlatform({ ...command, "maple.effect_ui.message": "init" }, "Load")),
		).toMatchObject({
			"Issued by": "Mount (init)",
		})
	})

	test("a slow phase reports how far past its budget it ran", () => {
		const platform = getCloudPlatform(slowUpdate, "effect_ui.update")
		expect(platform?.label).toBe("Effect UI slow update")
		expect(platform?.outcome).toEqual({ value: "26 ms over budget", bad: true })
		expect(fields(platform)).toMatchObject({ Took: "42 ms", Budget: "16 ms", Message: "ChangedFilter" })
	})

	test("a query shows why it fetched, and a cut-off page load says so", () => {
		expect(fields(getCloudPlatform(query, "orders"))).toEqual({ Trigger: "Invalidated", Restart: "Yes" })
		const cut = getCloudPlatform(
			{ ...pageload, "maple.navigation.interrupted": "true" },
			"pageload OrderDetail",
		)
		expect(cut?.outcome).toEqual({ value: "Cut off at 30 s", bad: true })
		expect(fields(cut)).toMatchObject({ "Document loaded": "180 ms", "App started": "420 ms" })
	})
})

const commandOf = (extra: Record<string, string>) => {
	const ui = effectUiSpan("SaveOrder", { ...command, ...extra })
	return ui?.kind === "command" ? ui : null
}

describe("how a Command came about and ended", () => {
	test("reads its source, outcome, result and the refetch wait with the queries still outstanding", () => {
		expect(
			commandOf({
				"maple.effect_ui.source": "DomEvent",
				"maple.effect_ui.source_name": "click",
				"maple.effect_ui.command.outcome": "Completed",
				"maple.effect_ui.command.result": "SavedOrder",
				"maple.effect_ui.command.wait": "budget",
				"maple.effect_ui.command.outstanding": '["orders","order-totals"]',
			}),
		).toMatchObject({
			source: "DomEvent",
			sourceName: "click",
			outcome: "Completed",
			interruptReason: null,
			result: "SavedOrder",
			wait: "budget",
			outstanding: ["orders", "order-totals"],
		})
	})

	test("an older SDK that reports none of it leaves every field empty and nothing to say", () => {
		const old = commandOf({})
		expect(old).toMatchObject({ source: null, outcome: null, wait: null, outstanding: [], result: null })
		expect(old === null ? undefined : commandEnding(old)).toBeNull()
	})

	test("an outcome the view does not know reads as unknown", () => {
		expect(commandOf({ "maple.effect_ui.command.outcome": "Paused" })?.outcome).toBeNull()
	})

	test("outstanding queries parse from a JSON array, a quoted list and a plain name", () => {
		expect(parseNames('["orders"]')).toEqual(["orders"])
		expect(parseNames("['orders', 'totals']")).toEqual(["orders", "totals"])
		expect(parseNames("orders")).toEqual(["orders"])
		expect(parseNames("[]")).toEqual([])
		expect(parseNames(null)).toEqual([])
	})

	test("a completed Command has no ending; an interrupted one says why, a failed one is an error", () => {
		const ending = (extra: Record<string, string>) => {
			const ui = commandOf(extra)
			return ui === null ? undefined : commandEnding(ui)
		}
		expect(ending({ "maple.effect_ui.command.outcome": "Completed" })).toBeNull()
		const interrupted = (reason: string) =>
			ending({
				"maple.effect_ui.command.outcome": "Interrupted",
				"maple.effect_ui.command.interrupt_reason": reason,
			})
		expect(interrupted("switch")).toMatchObject({ short: "superseded", tone: "neutral" })
		expect(interrupted("unmount")).toMatchObject({ label: "Stopped: component unmounted" })
		expect(interrupted("interrupt")).toMatchObject({ short: "interrupted" })
		expect(ending({ "maple.effect_ui.command.outcome": "Failed" })).toMatchObject({ tone: "error" })
	})

	test("the panel badges an ending and a refetch wait that gave up, and lists what was not refetched", () => {
		const superseded = getCloudPlatform(
			{
				...command,
				"maple.effect_ui.command.outcome": "Interrupted",
				"maple.effect_ui.command.interrupt_reason": "switch",
			},
			"SaveOrder",
		)
		expect(superseded?.outcome).toMatchObject({ value: "Superseded by a newer run", bad: false })
		const gaveUp = getCloudPlatform(
			{
				...command,
				"maple.effect_ui.source": "DomEvent",
				"maple.effect_ui.source_name": "click",
				"maple.effect_ui.command.outcome": "Completed",
				"maple.effect_ui.command.result": "SavedOrder",
				"maple.effect_ui.command.wait": "budget",
				"maple.effect_ui.command.outstanding": "orders",
			},
			"SaveOrder",
		)
		expect(gaveUp?.outcome).toMatchObject({ value: "Gave up waiting for refetch", bad: false })
		expect(fields(gaveUp)).toMatchObject({
			Trigger: "DOM event · click",
			Result: "SavedOrder",
			"Waited for refetch": "Gave up waiting",
			"Not refetched": "orders",
		})
		expect(
			getCloudPlatform({ ...command, "maple.effect_ui.command.outcome": "Completed" }, "SaveOrder")
				?.outcome,
		).toBeNull()
	})

	test("a row's mark is what set the Command off", () => {
		expect(
			spanTech(
				{ ...command, "maple.effect_ui.source": "Mount", "maple.effect_ui.message": "init" },
				"Load",
			),
		).toMatchObject({ icon: "CubeIcon", label: "Effect UI command · from init (mount)" })
		expect(sourceMark("DomEvent", "input")).toMatchObject({ icon: "KeyboardIcon", text: "input" })
		expect(sourceMark("Portal", null)).toMatchObject({ kind: "Portal", text: "portal" })
	})
})

describe("effectUiStory", () => {
	const event = (name: string, offsetMs: number, attributes: Record<string, string>) => ({
		name,
		timestamp: "2026-10-01 11:43:32.000",
		offsetMs,
		attributes,
	})
	const message = (tag: string, offsetMs: number, extra: Record<string, string> = {}) =>
		event(tag, offsetMs, {
			"maple.effect_ui.event": "message",
			"maple.effect_ui.message": tag,
			"maple.effect_ui.source": "DomEvent",
			"maple.effect_ui.component": "OrderForm",
			...extra,
		})

	test("keeps only message events, in time order, with where each came from", () => {
		expect(
			effectUiStory([
				message("SavedOrder", 47, {
					"maple.effect_ui.source": "Command",
					"maple.effect_ui.source_name": "SaveOrder",
				}),
				event("exception", 20, { "exception.type": "Boom" }),
				message("ClickedSave", 3, { "maple.effect_ui.source_name": "click" }),
			]),
		).toEqual([
			{
				message: "ClickedSave",
				source: "DomEvent",
				sourceName: "click",
				component: "OrderForm",
				offsetMs: 3,
				timestamp: "2026-10-01 11:43:32.000",
			},
			{
				message: "SavedOrder",
				source: "Command",
				sourceName: "SaveOrder",
				component: "OrderForm",
				offsetMs: 47,
				timestamp: "2026-10-01 11:43:32.000",
			},
		])
	})

	test("a message event without its tag attribute falls back to the event's name", () => {
		expect(effectUiStory([event("Ticked", 1, { "maple.effect_ui.event": "message" })])).toMatchObject([
			{ message: "Ticked", source: null, component: null },
		])
	})
})
