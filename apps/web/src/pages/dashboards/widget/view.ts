// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's page: its title, the loading and not-found states, the editor and the leave confirmation. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import type { Status, WidgetEditorModel } from "./def"
import { WidgetEditorMessage } from "./messages"

type H = Html.H<WidgetEditorMessage>
const Msg = WidgetEditorMessage

export const LEAVE_DIALOG_ID = "widget-editor-leave-dialog"

const editorSkeleton = (h: H) =>
	h.div.attrs({ role: "status", "aria-label": "Loading widget" }).children(
		h.span.class("sr-only").children("Loading widget"),
		VStack(h, { gap: "6" })
			.attr("aria-hidden", "true")
			.children(
				h.div
					.class(
						"h-64 w-full overflow-hidden rounded-md ring-1 ring-border bg-card p-2 animate-tile-in motion-reduce:animate-none",
					)
					.attr("style", styleText({ animationDelay: "0ms" }))
					.children(ChartSkeleton(h, "line")),
				VStack(h, { gap: "4", className: "max-w-md" }).children(
					Arr.map([1, 2, 3, 4], (index) =>
						VStack(h, { gap: "1.5", className: "animate-tile-in motion-reduce:animate-none" })
							.attr("style", styleText({ animationDelay: `${Num.multiply(index, 40)}ms` }))
							.children(
								Skeleton(h, { className: "h-3 w-20" }),
								Skeleton(h, { className: "h-9 w-full" }),
							),
					),
				),
			),
	)

/** No such widget on this board. */
const notFound = (h: H, widgetId: string, dashboardHref: string) =>
	ResourceNotFound(h, {
		title: "Widget not found",
		description: [
			"No widget with id ",
			InlineCode(h, { className: "break-all px-1.5 py-0.5" }).children(widgetId),
		],
		back: { href: dashboardHref, label: "Back to dashboard" },
		className: "py-24",
	})

/** The widget's name as the page title, the dashboard it sits on in the label above. */
const titleOf = (h: H, status: Status, model: WidgetEditorModel, boardName: string | null) => {
	if (status === "Missing") return undefined
	if (status === "Loading" || model.state === null || boardName === null)
		return DetailTitleSkeleton(h, false)
	const name = Str.trim(model.state.title)
	return DetailTitle(h, {
		kind: ["Widget", boardName],
		title: [name === "" ? "Untitled widget" : name],
		placeholder: name === "",
	})
}

const leaveDialog = (h: H, isOpen: boolean) =>
	ConfirmDialog(h, {
		id: LEAVE_DIALOG_ID,
		open: isOpen,
		onClose: Msg.ClosedLeaveDialog(),
		title: "Unsaved changes",
		description: "You have unsaved widget changes. Are you sure you want to leave?",
		cancelLabel: "Stay",
		confirmLabel: "Discard changes",
		onConfirm: Msg.ClickedDiscard(),
	})

export type PageInputs<R> = Readonly<{
	status: Status
	model: WidgetEditorModel
	boardName: string | null
	widgetId: string
	dashboardHref: string
	/** The open editor: the preview and query editor beside the settings rail. */
	editor: () => View.Content<WidgetEditorMessage, R> | null
}>

export const pageView = <R>(h: H, inputs: PageInputs<R>) =>
	h.div
		.class("contents")
		.children(
			DashboardPage(
				h,
				{ width: "full", titleContent: titleOf(h, inputs.status, inputs.model, inputs.boardName) },
				[
					inputs.status === "Ready"
						? inputs.editor()
						: inputs.status === "Missing"
							? notFound(h, inputs.widgetId, inputs.dashboardHref)
							: editorSkeleton(h),
				],
			),
			leaveDialog(h, inputs.model.isLeaveOpen),
		)
