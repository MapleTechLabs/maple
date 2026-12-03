// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { CopyStatus } from "../ui/copy-button.helpers"
import { init, Message as ToastMessage, Model as ToastModel } from "../ui/toast.helpers"
import { addToast as add, updateToasts as toastUpdate } from "./ToastStack"
import { ErrorSection } from "./ErrorSection"
import { SignalEmptyState } from "./SignalEmptyState"
import { MeasureToast, PortalToasts } from "./Toast"
import { ToastRegions } from "./ToastView"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** A root that owns the toast stack and runs `ToastStack`'s update, as the app root will. */
const ToastHost = Html.component({
	name: "ToastHost",
	model: Schema.Struct({ stack: ToastModel, last: Schema.String }),
	message: ToastMessage,
}).make({
	init: () => ({
		stack: add(init("toasts"), {
			type: "success",
			title: "Schema applied",
			description: "14 tables.",
			timeoutMs: 0,
			actionLabel: "Undo",
		}).model,
		last: "",
	}),
	update: ($, message) =>
		$.evolve({ stack: (stack) => toastUpdate(stack, message).model, last: () => message._tag }),
	view: (h, model) =>
		h.main.children(
			ToastRegions(h, model.stack, (message) => message),
			h.output.children(model.last),
		),
})

const toast = HtmlLocator.role("dialog", { name: "Schema applied" })
const viewport = Locator.attr("data-slot", "toast-viewport")

/** The two portals and the toast's measure mount, acknowledged as running. */
const mounted = (s: HtmlScene.Steps<typeof ToastHost>) =>
	s
		.expectMount(PortalToasts({ slot: "toast-portal" }))
		.expectMount(PortalToasts({ slot: "toast-portal-anchored" }))
		.expectMount(MeasureToast({ toastId: "toasts-0" }))

describe("toast regions", () => {
	it("both Notifications regions portal to the body; the toast measures itself", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ToastHost, {})
					s.expect(HtmlLocator.role("region", { name: "Notifications" })).toHaveCount(2)
					mounted(s)
					s.expect(toast).toHaveAttribute("data-starting-style", "")
					s.mounted(MeasureToast, 88)
					s.expect(toast).toHaveStyle({ "--toast-height": "88px" })
					s.expect(viewport).toHaveStyle({ "--toast-frontmost-height": "88px" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Escape on a toast starts its exit; other keys pass", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ToastHost, {})
					mounted(s)
					s.keydown(toast, "a").expectIgnored()
					s.keydown(toast, "Escape").expectDefaultPrevented()
					s.expect(toast).toHaveAttribute("data-ending-style", "")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the action button tells the owner which toast's action ran", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ToastHost, {})
					mounted(s)
					s.click(HtmlLocator.role("button", { name: "Undo" }))
					s.expect(Locator.text("ClickedToastAction")).toExist()
					s.expect(toast).toHaveAttribute("data-ending-style", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("hovering or focusing into the region holds and expands the stack", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ToastHost, {})
					mounted(s)
					s.fire(viewport, "pointerenter")
					s.expect(toast).toHaveAttribute("data-expanded", "")
					s.fire(viewport, "pointerleave")
					s.expect(toast).toHaveAttribute("data-expanded", false)
					// Focus moving between toasts inside the region is not an arrival.
					s.fire(viewport, "focusin", { within: true }).expectIgnored()
					s.fire(viewport, "focusin", { within: false })
					s.expect(toast).toHaveAttribute("data-expanded", "")
					s.fire(viewport, "focusout", { within: true }).expectIgnored()
					s.fire(viewport, "focusout", { within: false })
					s.expect(toast).toHaveAttribute("data-expanded", false)
				}),
			),
		).resolves.toBeUndefined()
	})
})

const SectionMessage = UiSchema.TaggedEnum({ Toggled: {}, CopiedBody: {}, CopiedPrompt: {} })

/** A page that owns the error section's expansion and counts each copy. */
const SectionHost = Html.component({
	name: "ErrorSectionHost",
	props: Schema.Struct({ message: Schema.String }),
	model: Schema.Struct({
		isExpanded: Schema.Boolean,
		body: Schema.Finite,
		prompt: Schema.Finite,
		status: CopyStatus,
	}),
	message: SectionMessage,
}).make({
	init: () => ({ isExpanded: false, body: 0, prompt: 0, status: "idle" as const }),
	update: ($, message) =>
		SectionMessage.match(message, {
			Toggled: () => $.evolve({ isExpanded: (open) => !open }),
			CopiedBody: () => $.evolve({ body: (n) => n + 1, status: () => "copied" as const }),
			CopiedPrompt: () => $.evolve({ prompt: (n) => n + 1 }),
		}),
	view: (h, model) =>
		h.div.children(
			ErrorSection(h, {
				message: h.props.message,
				isExpanded: model.isExpanded,
				onToggle: SectionMessage.Toggled(),
				bodyStatus: model.status,
				onCopyBody: SectionMessage.CopiedBody(),
				prompt: {
					status: "idle",
					onCopy: SectionMessage.CopiedPrompt(),
					trigger: { "data-tooltip": "Copy as a prompt" },
				},
			}),
			h.output.children(`body ${model.body} prompt ${model.prompt}`),
		),
})

describe("error section", () => {
	const LONG = "one\ntwo\nthree\nfour\nfive"

	it("a long body shows more and less", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SectionHost, { message: LONG })
					s.expect(HtmlLocator.role("button", { name: "Show more" })).toHaveAttribute(
						"aria-expanded",
						"false",
					)
					s.click(HtmlLocator.role("button", { name: "Show more" }))
					s.expect(HtmlLocator.role("button", { name: "Show less" })).toHaveAttribute(
						"aria-expanded",
						"true",
					)
					s.click(HtmlLocator.role("button", { name: "Show less" }))
					s.expect(HtmlLocator.role("button", { name: "Show more" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a short body has no toggle", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SectionHost, { message: "short" })
					s.expect(HtmlLocator.role("button", { name: /Show/ })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the body and the prompt control copy separately", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SectionHost, { message: "short" })
					// A live tooltip's trigger lands on the prompt control, which then wears the trigger slot.
					s.expect(
						HtmlLocator.role("button", { name: "Copy error as an AI prompt" }),
					).toHaveAttributes({
						"data-tooltip": "Copy as a prompt",
						"data-slot": "tooltip-trigger",
					})
					s.click(HtmlLocator.role("button", { name: "Copy error as an AI prompt" }))
					s.expect(Locator.text("body 0 prompt 1")).toExist()
					s.click(HtmlLocator.role("button", { name: "Copy error message" }))
					s.expect(Locator.text("body 1 prompt 1")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Copy error message" })).toHaveAttribute(
						"data-copy-status",
						"copied",
					)
				}),
			),
		).resolves.toBeUndefined()
	})
})

const EmptyMessage = UiSchema.TaggedEnum({ Cleared: {}, Widened: {} })

/** A signal page's empty state, filtered or in a quiet window. */
const EmptyHost = Html.component({
	name: "SignalEmptyHost",
	props: Schema.Struct({ isFiltered: Schema.Boolean }),
	model: Schema.Struct({ last: Schema.String }),
	message: EmptyMessage,
}).make({
	init: () => ({ last: "" }),
	update: ($, message) => $.evolve({ last: () => message._tag }),
	view: (h, model) =>
		h.div.children(
			SignalEmptyState(h, {
				signal: "traces",
				presence: { status: "present", lastSeenMs: 7 * 60_000 },
				nowMs: 10 * 60_000,
				timeZone: "UTC",
				isFiltered: h.props.isFiltered,
				onClearFilters: EmptyMessage.Cleared(),
				onWidenRange: EmptyMessage.Widened(),
				onramp: { source: [], content: [] },
			}),
			h.output.children(model.last),
		),
})

describe("signal empty state", () => {
	it("a quiet window says when data last came and widens the range", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(EmptyHost, { isFiltered: false })
					s.expect(Locator.text("3m ago")).toExist()
					s.click(HtmlLocator.role("button", { name: "Widen time range" }))
					s.expect(Locator.text("Widened")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("filtered, it offers to clear the filters", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(EmptyHost, { isFiltered: true })
					s.expect(Locator.text("No traces match these filters")).toExist()
					s.click(HtmlLocator.role("button", { name: "Clear filters" }))
					s.expect(Locator.text("Cleared")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
