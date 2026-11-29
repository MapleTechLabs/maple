import { type HtmlBuilder, inertHtml as ih } from "foldkit/html"
import { all, Command, expect, expectAll, given, keydown, Mount, role, scene, selector } from "foldkit/scene"
import { expect as assert, describe, test } from "vitest"
import {
	add,
	init,
	type Message,
	Message as ToastMessage,
	type Model,
	MeasureToast,
	PortalToasts,
	update,
	WaitForToastExit,
} from "./toast"
import { regions } from "./toast-view"
import { Array as Arr } from "effect"

/** Toasts: both Notifications regions, the newest toast first, timeouts and the exit transition. */
const view = (model: Model, h: HtmlBuilder<Message>) =>
	ih.main(
		[],
		regions(h, model, (message: Message) => message),
	)
const config = { update, view }

const toast = (name: string) => role("dialog", { name })
const portalsMounted = () => [
	Mount.resolve(PortalToasts, ToastMessage.CompletedPortalToasts()),
	Mount.resolve(PortalToasts, ToastMessage.CompletedPortalToasts()),
]
const measured = () =>
	Mount.resolve(MeasureToast, ToastMessage.MeasuredToast({ toastId: "toasts-0", height: 88 }))

const added = (timeoutMs: number) =>
	add(init("toasts"), { type: "success", title: "Schema applied", description: "14 tables.", timeoutMs })
const entered = (timeoutMs: number) =>
	update(added(timeoutMs).model, ToastMessage.CompletedToastEnter({ toastId: "toasts-0" })).model

const commandNames = (result: { commands?: ReadonlyArray<{ name: string }> }) =>
	Arr.map(result.commands ?? [], (command) => command.name)

describe("toast scene", () => {
	test("an empty page still has both Notifications regions", () => {
		scene(
			config,
			given(init("toasts")),
			...portalsMounted(),
			expectAll(all.role("region", { name: "Notifications" })).toHaveCount(2),
		)
	})

	test("add starts the enter transition and, with a timeout, its timer", () => {
		assert(commandNames(added(5000))).toContain("WaitToastTimeout")
		assert(commandNames(added(0))).toEqual(["WaitForToastPaint"])
		scene(
			config,
			given(added(0).model),
			...portalsMounted(),
			measured(),
			expect(toast("Schema applied")).toHaveAttr("data-starting-style", ""),
			expect(toast("Schema applied")).toHaveAttr("data-type", "success"),
			expect(selector('[data-slot="toast-viewport"]')).toHaveStyle("--toast-frontmost-height", "88px"),
		)
	})

	test("the timeout closes it with its exit transition, after which it leaves", () => {
		const closing = update(
			entered(5000),
			ToastMessage.ElapsedToastTimeout({ toastId: "toasts-0", generation: 0 }),
		)
		assert(commandNames(closing)).toEqual(["WaitForToastExit"])
		scene(
			config,
			given(closing.model),
			...portalsMounted(),
			measured(),
			expect(toast("Schema applied")).toHaveAttr("data-ending-style", ""),
		)
		const removed = update(closing.model, ToastMessage.EndedToastTransition({ toastId: "toasts-0" }))
		assert(removed.model.toasts).toEqual([])
	})

	test("a hovered region holds the timeout instead of closing the toast", () => {
		const hovering = update(entered(5000), ToastMessage.EnteredViewport())
		assert(commandNames(hovering)).toEqual(["ReadToastPauseTime"])
		const hovered = hovering.model
		const elapsed = update(
			hovered,
			ToastMessage.ElapsedToastTimeout({ toastId: "toasts-0", generation: 0 }),
		)
		assert(Arr.map(elapsed.model.toasts, (item) => item.phase)).toEqual(["Open"])
		assert(commandNames(elapsed)).toEqual([])
		scene(
			config,
			given(hovered),
			...portalsMounted(),
			measured(),
			expect(toast("Schema applied")).toHaveAttr("data-expanded", ""),
		)
	})

	test("leaving the region resumes the timer with what was left, not the full timeout", () => {
		const started = update(
			entered(5000),
			ToastMessage.StartedToastTimer({ toastId: "toasts-0", generation: 0, deadlineMs: 10_000 }),
		).model
		const hovered = update(started, ToastMessage.EnteredViewport()).model
		const held = update(hovered, ToastMessage.PausedToastTimers({ nowMs: 9_000 })).model
		const left = update(held, ToastMessage.LeftViewport())
		const waits = Arr.filter(left.commands ?? [], (command) => command.name === "WaitToastTimeout")
		assert(Arr.map(waits, (command) => command.args)).toEqual([
			{ toastId: "toasts-0", generation: 2, timeoutMs: 1_000 },
		])
		const stale = update(
			left.model,
			ToastMessage.ElapsedToastTimeout({ toastId: "toasts-0", generation: 0 }),
		)
		assert(Arr.map(stale.model.toasts, (item) => item.phase)).toEqual(["Open"])
		const due = update(
			left.model,
			ToastMessage.ElapsedToastTimeout({ toastId: "toasts-0", generation: 2 }),
		)
		assert(Arr.map(due.model.toasts, (item) => item.phase)).toEqual(["Ending"])
	})

	test("Escape on a toast closes it", () => {
		scene(
			config,
			given(entered(0)),
			...portalsMounted(),
			measured(),
			keydown(toast("Schema applied"), "Escape"),
			Command.resolve(WaitForToastExit, ToastMessage.EndedToastTransition({ toastId: "toasts-0" })),
			Mount.expectEnded(MeasureToast),
			expect(toast("Schema applied")).toBeAbsent(),
		)
	})
})
