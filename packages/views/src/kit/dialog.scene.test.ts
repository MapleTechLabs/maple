// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import { Dialog, DialogEvents, type DialogProps, MountDialog } from "./Dialog"
import { DialogDescription, DialogFooter, DialogHeader, DialogPortal, DialogTitle } from "./DialogView"

// Dialog through a consumer's markup: trigger, Escape, outside press, Close buttons and the
// transition the portal's Mount reports.

const ID = "rename"

const scene = (props: DialogProps) =>
	HtmlScene.make(Dialog, props, {
		elements: Html,
		view: (dialog, h) =>
			h.main.children(
				dialog.trigger(h.button).children("Rename dashboard"),
				DialogPortal(h, dialog)?.children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", ID).children("Rename dashboard"),
						DialogDescription(h, "dialog", ID).children("Shown in the sidebar."),
					),
					DialogFooter(h, "dialog").children(dialog.close(h.button).children("Cancel")),
				),
			),
	})

/** Runs a scene: its `expect`, `emitted` and `expectMount` steps are the assertions. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const dialog = HtmlLocator.role("dialog", { name: "Rename dashboard" })
const alertDialog = HtmlLocator.role("alertdialog", { name: "Rename dashboard" })
const trigger = HtmlLocator.role("button", { name: "Rename dashboard" })
const portal = Locator.attr("data-base-ui-portal")

const mount = (open: boolean, overrides: Partial<Parameters<typeof MountDialog>[0]> = {}) =>
	MountDialog({
		id: ID,
		open,
		hasTrigger: true,
		isPopupFocused: false,
		isReturningFocus: true,
		...overrides,
	})

const closed: DialogProps = { id: ID, kind: "dialog", open: false }
const opened: DialogProps = { ...closed, open: true }

describe("dialog scene", () => {
	it("the trigger asks to open; the parent's open plays the entry, labelled by its title", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(closed)
				s.expect(dialog)
					.toBeAbsent()
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
					.click(trigger)
					.emitted(DialogEvents.RequestedOpen())
					.props(opened)
					.expectMount(mount(true))
					.expect(dialog)
					.toHaveAttribute("data-starting-style", "")
					.expect(dialog)
					.toHaveAttribute("data-open", "")
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "true")
					.expect(trigger)
					.toHaveAttribute("aria-controls", `${ID}-popup`)
					.mounted(MountDialog, { _tag: "Entered" })
					.expect(dialog)
					.toHaveAttribute("data-starting-style", false)
					.expect(dialog)
					.toHaveAttribute("data-open", "")
			}),
		))

	it("Escape asks to close; the parent's close plays the exit, then the portal leaves", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true))
					.expect(dialog)
					.toHaveAttribute("data-starting-style", false)
					.keydown(portal, "Escape")
					.emitted(DialogEvents.RequestedClose())
					.expectDefaultPrevented()
					.props(closed)
					.expectMount(mount(false))
					.expect(dialog)
					.toHaveAttribute("data-ending-style", "")
					.expect(dialog)
					.toHaveAttribute("data-closed", "")
					.expect(trigger)
					.toHaveAttribute("aria-controls", `${ID}-popup`)
					.mounted(MountDialog, { _tag: "Exited" })
					.expect(dialog)
					.toBeAbsent()
					.expect(trigger)
					.toHaveAttribute("aria-controls", false)
			}),
		))

	it("a refused close keeps it open: the dialog only asks", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true))
					.mounted(MountDialog, { _tag: "PressedEscape" })
					.emitted(DialogEvents.RequestedClose())
					.expect(dialog)
					.toHaveAttribute("data-open", "")
			}),
		))

	it("a press outside the popup asks to close", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true))
					.mounted(MountDialog, { _tag: "PressedOutside" })
					.emitted(DialogEvents.RequestedClose())
			}),
		))

	it("a Close button in the content and the close icon both ask to close", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true))
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(DialogEvents.RequestedClose())
					.click(HtmlLocator.role("button", { name: "Close" }))
					.emitted(DialogEvents.RequestedClose())
			}),
		))

	it("the trigger of an open dialog asks to close it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true)).click(trigger).emitted(DialogEvents.RequestedClose())
			}),
		))

	it("an alert dialog ignores outside presses and has no close icon", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ ...opened, kind: "alert-dialog" })
				s.expectMount(mount(true))
					.mounted(MountDialog, { _tag: "PressedOutside" })
					.expect(alertDialog)
					.toHaveAttribute("data-open", "")
					.expect(HtmlLocator.role("button", { name: "Close" }))
					.toBeAbsent()
			}),
		))

	it("a newer open overtakes an exit: a late settle leaves it shown", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true))
					.props(closed)
					.expectMount(mount(false))
					.props(opened)
					.expectMount(mount(true))
					.mounted(MountDialog, { _tag: "Exited" })
					.expect(dialog)
					.toHaveAttribute("data-open", "")
					.expect(dialog)
					.toHaveAttribute("data-ending-style", false)
			}),
		))
})
