// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import * as FoldkitDialog from "../ui/dialog"
import * as FoldkitDialogView from "../ui/dialog-view"
import { Dialog, type DialogProps } from "./Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogFooterHint,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	type DialogPortalOptions,
	DialogTitle,
} from "./DialogView"

const ID = "rename"

type Case = Readonly<{
	kind: FoldkitDialog.Kind
	isOpen: boolean
	options?: DialogPortalOptions
}>

/** The Foldkit dialog with a trigger button and a title, description, panel and footer. */
const foldkitDialog = (h: HtmlBuilder<unknown>, { kind, isOpen, options = {} }: Case): FoldkitHtml =>
	h.submodel({
		slotId: "dialog",
		model: FoldkitDialog.init(ID, kind, { isOpen }),
		view: FoldkitDialogView.view,
		toParentMessage: (message) => message,
		viewInputs: {
			...options,
			toView: ({ trigger, portal }) =>
				h.main([], [h.button([...trigger], ["Rename dashboard"]), portal]),
			toContent: (close) => [
				FoldkitDialogView.dialogHeader(h, kind === "command-dialog" ? "dialog" : kind, [
					FoldkitDialogView.dialogTitle(h, "dialog", ID, "Rename dashboard"),
					FoldkitDialogView.dialogDescription(h, "dialog", ID, "Shown in the sidebar."),
				]),
				FoldkitDialogView.dialogPanel(h, "dialog", ID, [h.p([], ["Body"])]),
				FoldkitDialogView.dialogFooter(h, "dialog", [
					FoldkitDialogView.dialogFooterHint(h, "Saved on close"),
					h.button([...close], ["Cancel"]),
				]),
			],
		},
	})

const effectUiDialog = (h: Html.H<unknown>, { kind, isOpen, options = {} }: Case) => {
	const props: DialogProps = { id: ID, kind, open: isOpen }
	return Dialog(h, {
		props,
		onEmit: (event) => event,
		view: (dialog) =>
			h.main.children(
				dialog.trigger(h.button).children("Rename dashboard"),
				DialogPortal(h, dialog, options)?.children(
					DialogHeader(h, kind === "command-dialog" ? "dialog" : kind).children(
						DialogTitle(h, "dialog", ID).children("Rename dashboard"),
						DialogDescription(h, "dialog", ID).children("Shown in the sidebar."),
					),
					DialogPanel(h, "dialog", ID).children(h.p.children("Body")),
					DialogFooter(h, "dialog").children(
						DialogFooterHint(h, "Saved on close"),
						dialog.close(h.button).children("Cancel"),
					),
				),
			),
	})
}

const expectParity = async (c: Case) =>
	expect(
		await parityDifference(
			(h) => foldkitDialog(h, c),
			(h) => effectUiDialog(h, c),
		),
	).toBeNull()

describe("dialog parity", () => {
	it("each kind closed draws only the trigger", async () => {
		for (const kind of FoldkitDialog.Kind.literals) await expectParity({ kind, isOpen: false })
	})

	it("each kind open draws the portal, scrim, popup and parts", async () => {
		for (const kind of FoldkitDialog.Kind.literals) await expectParity({ kind, isOpen: true })
	})

	it("the popup options", async () => {
		const cases: ReadonlyArray<DialogPortalOptions> = [
			{ className: "max-w-xl", closeClassName: "top-3", hasDescription: false },
			{ showCloseButton: false, hasTitle: false, ariaLabel: "Command palette" },
			{ isBottomStickOnMobile: false, nestedDialogs: 2 },
			{ isNested: true },
		]
		for (const options of cases) await expectParity({ kind: "dialog", isOpen: true, options })
	})

	it("a sheet on each side, size and scrim", async () => {
		for (const side of ["right", "left", "top", "bottom"] as const) {
			await expectParity({ kind: "sheet", isOpen: true, options: { side } })
		}
		for (const size of ["default", "form", "wide"] as const) {
			await expectParity({
				kind: "sheet",
				isOpen: true,
				options: { side: "left", size, scrim: "panel" },
			})
		}
	})
})
