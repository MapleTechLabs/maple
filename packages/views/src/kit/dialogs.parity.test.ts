// @effect-diagnostics experimentalApiUsage:off
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { confirmDialog } from "../ui/confirm-dialog"
import * as FoldkitDialog from "../ui/dialog"
import { formDialog, formDialogForm } from "../ui/form-dialog"
import { icon } from "../ui/icon"
import { layer } from "../ui/layer"
import { scrollArea } from "../ui/scroll-area"
import { leftSheet, sidePanelSheet, type SidePanelSheetOptions } from "../ui/sheet"
import { sidePanelFrame } from "../ui/side-panel"
import { ConfirmDialog } from "./ConfirmDialog"
import { FormDialog, FormDialogForm } from "./FormDialog"
import { Icon } from "./Icon"
import { Layer } from "./Layer"
import { ScrollArea, type ScrollAreaOptions } from "./ScrollArea"
import { LeftSheet, SidePanelSheet } from "./Sheet"
import { SidePanelFrame } from "./SidePanel"

const ID = "delete-board"

/** Options both dialogs take: plain text where they take rich copy. */
type ConfirmCase = Readonly<{
	title: string | ReadonlyArray<string>
	description?: string
	children?: ReadonlyArray<string>
	confirmLabel: string
	hasIcon?: boolean
	cancelLabel?: string
	tone?: "destructive" | "default"
	onConfirm: string
	secondaryAction?: Readonly<{ label: string; onClick: string }>
	isPending?: boolean
	isConfirmDisabled?: boolean
	className?: string
	isNested?: boolean
	hasCustomIcon?: boolean
}>

const confirmCases: ReadonlyArray<ConfirmCase> = [
	{ title: "Delete board?", confirmLabel: "Delete", onConfirm: "Confirmed" },
	{
		title: ["Delete ", "checkout", "?"],
		description: "This cannot be undone.",
		children: ["Three widgets go with it."],
		confirmLabel: "Delete",
		cancelLabel: "Keep",
		onConfirm: "Confirmed",
		secondaryAction: { label: "Archive", onClick: "Archived" },
		className: "max-w-md",
	},
	{ title: "Reset?", confirmLabel: "Reset", onConfirm: "Confirmed", tone: "default", hasIcon: false },
	{ title: "Deleting", confirmLabel: "Delete", onConfirm: "Confirmed", isPending: true, isNested: true },
	{
		title: "Pick one",
		confirmLabel: "Go",
		onConfirm: "Confirmed",
		isConfirmDisabled: true,
		hasCustomIcon: true,
	},
]

/** What a Foldkit side panel footer is handed: the close button's attributes. */
type SheetFooterClose = Parameters<NonNullable<SidePanelSheetOptions<unknown>["footer"]>>[0]

describe("confirm dialog parity", () => {
	it("closed draws nothing; open draws each option", async () => {
		for (const isOpen of [false, true]) {
			for (const { hasCustomIcon, ...c } of confirmCases) {
				expect(
					await parityDifference(
						(h) => {
							const options = {
								...c,
								slotId: ID,
								model: FoldkitDialog.init(ID, "alert-dialog", { isOpen }),
								toParentMessage: (message: unknown) => message,
							}
							return hasCustomIcon === true
								? confirmDialog(h, { ...options, icon: icon(h, "BoltIcon") })
								: confirmDialog(h, options)
						},
						(h) => {
							const options = { ...c, id: ID, open: isOpen, onClose: "Closed" }
							return hasCustomIcon === true
								? ConfirmDialog(h, { ...options, icon: Icon(h, "BoltIcon") })
								: ConfirmDialog(h, options)
						},
					),
				).toBeNull()
			}
		}
	})
})

type FormCase = Readonly<{
	title: string | ReadonlyArray<string>
	titleClassName?: string
	description?: string
	onSubmit: string
	submitLabel: string
	cancelLabel?: string
	isPending?: boolean
	isSubmitDisabled?: boolean
	isNested?: boolean
	submitVariant?: "default" | "destructive"
	className?: string
	panelClassName?: string
}>

const formCases: ReadonlyArray<FormCase> = [
	{ title: "Rename", onSubmit: "Submitted", submitLabel: "Save" },
	{
		title: ["Connect ", "GitHub"],
		titleClassName: "flex gap-2",
		description: "Press Enter to save.",
		onSubmit: "Submitted",
		submitLabel: "Connect",
		cancelLabel: "Not now",
		submitVariant: "destructive",
		className: "max-w-xl",
		panelClassName: "gap-6",
		isNested: true,
	},
	{ title: "Saving", onSubmit: "Submitted", submitLabel: "Save", isPending: true },
	{ title: "Invalid", onSubmit: "Submitted", submitLabel: "Save", isSubmitDisabled: true },
]

describe("form dialog parity", () => {
	it("each option, with and without fields and a footer start", async () => {
		for (const c of formCases) {
			for (const hasFields of [false, true]) {
				expect(
					await parityDifference(
						(h) =>
							formDialog(h, {
								...c,
								slotId: ID,
								model: FoldkitDialog.init(ID, "dialog", { isOpen: true }),
								toParentMessage: (message) => message,
								fields: hasFields ? [h.input([h.Name("name")])] : [],
								footerStart: hasFields ? h.span([], ["Hint"]) : undefined,
							}),
						(h) =>
							FormDialog(h, {
								...c,
								id: ID,
								open: true,
								onClose: "Closed",
								fields: hasFields ? [h.input.attr("name", "name")] : [],
								footerStart: hasFields ? h.span.children("Hint") : undefined,
							}),
					),
				).toBeNull()
			}
		}
	})

	it("the bare form, with and without a submit", async () => {
		for (const onSubmit of [undefined, "Submitted"]) {
			expect(
				await parityDifference(
					(h) => formDialogForm(h, onSubmit, [h.p([], ["Body"])]),
					(h) => FormDialogForm(h, onSubmit).children(h.p.children("Body")),
				),
			).toBeNull()
		}
	})
})

describe("sheet parity", () => {
	it("the left sheet with each option", async () => {
		for (const options of [
			{ id: "nav", title: "Menu", description: "Pages", onDismiss: "Dismissed" },
			{
				id: "nav",
				title: "Menu",
				description: "Pages",
				onDismiss: "Dismissed",
				className: "w-72",
				headerClassName: "sr-only",
				slot: "sidebar",
			},
		]) {
			expect(
				await parityDifference(
					(h) =>
						leftSheet(h, { ...options, popupAttributes: [h.DataAttribute("mobile", "true")] }, [
							h.nav([], ["Links"]),
						]),
					(h) =>
						LeftSheet(h, options).attr("data-mobile", "true").children(h.nav.children("Links")),
				),
			).toBeNull()
		}
	})

	it("the side panel sheet closed, open, sized, with a footer and as a form", async () => {
		for (const isOpen of [false, true]) {
			for (const variant of [
				{ size: undefined, hasFooter: false, onSubmit: undefined, description: undefined },
				{
					size: "compact" as const,
					hasFooter: true,
					onSubmit: "Saved",
					description: "Who gets paged.",
				},
				{ size: "wide" as const, hasFooter: true, onSubmit: undefined, description: undefined },
			]) {
				expect(
					await parityDifference(
						(h) =>
							sidePanelSheet(h, {
								sheet: FoldkitDialog.init(ID, "sheet", { isOpen }),
								title: "Edit rule",
								...(variant.description === undefined
									? undefined
									: { description: variant.description }),
								...(variant.size === undefined ? undefined : { size: variant.size }),
								body: [h.p([], ["Body"])],
								...(variant.hasFooter
									? {
											footer: (close: SheetFooterClose) => [
												h.button([...close], ["Cancel"]),
												h.button([h.Type("submit")], ["Save"]),
											],
										}
									: undefined),
								...(variant.onSubmit === undefined
									? undefined
									: { onSubmit: variant.onSubmit }),
								toParentMessage: (message) => message,
							}),
						(h) =>
							SidePanelSheet(h, {
								id: ID,
								open: isOpen,
								onClose: "Closed",
								title: "Edit rule",
								description: variant.description,
								size: variant.size,
								body: [h.p.children("Body")],
								footer: variant.hasFooter
									? (dialog) => [
											dialog.close(h.button).children("Cancel"),
											h.button.attr("type", "submit").children("Save"),
										]
									: undefined,
								onSubmit: variant.onSubmit,
							}),
					),
				).toBeNull()
			}
		}
	})
})

describe("scroll area, layer and side panel frame parity", () => {
	it("the scroll area with each option", async () => {
		const cases: ReadonlyArray<ScrollAreaOptions> = [
			{ idPrefix: "list" },
			{ idPrefix: "list", className: "h-64", scrollFade: true, scrollbarGutter: true },
			{ idPrefix: "list", overflowY: { endPx: 120, thumbHeightPx: 40 } },
			{ idPrefix: "list", hasMeasuredScrollbar: true },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) =>
						scrollArea(h, { ...options, viewportAttributes: [h.DataAttribute("probe", "")] }, [
							h.p([], ["Rows"]),
						]),
					(h) => ScrollArea(h, options).attr("data-probe", "").children(h.p.children("Rows")),
				),
			).toBeNull()
		}
	})

	it("the layer clipped or not, with a class", async () => {
		for (const options of [{}, { clip: true, className: "z-10" }]) {
			expect(
				await parityDifference(
					(h) => layer(h, options, [h.span([], ["Glow"])]),
					(h) => Layer(h, options).children(h.span.children("Glow")),
				),
			).toBeNull()
		}
	})

	it("the side panel frame", async () => {
		expect(
			await parityDifference(
				(h) => sidePanelFrame(h, [h.p([], ["Span"])]),
				(h) => SidePanelFrame(h).children(h.p.children("Span")),
			),
		).toBeNull()
	})
})
