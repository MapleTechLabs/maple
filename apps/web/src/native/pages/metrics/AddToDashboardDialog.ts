// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The add-to-dashboard dialog (Effect UI), as `page/metrics/detail/add-to-dashboard`'s view. */
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Input } from "@maple/views/kit/Input"
import { Pressable } from "@maple/views/kit/Pressable"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import type { DashboardChoice } from "../../queries/metric-detail"
import type { AddToDashboard, Busy } from "./add-to-dashboard"
import { MetricDetailMessage } from "./detail-messages"

type H = Html.H<MetricDetailMessage>

export const ADD_TO_DASHBOARD_ID = "metric-add-to-dashboard"

/** While a write is out every row is disabled; the picked one shows a spinner in place of its count. */
const ChoiceRow = (h: H, dashboard: DashboardChoice, busy: Busy) =>
	Pressable(h, {
		isDisabled: busy._tag !== "Idle",
		className:
			"flex w-full items-center justify-between gap-2 rounded-sm border px-3 py-2 text-left text-sm hover:bg-surface-sunken active:bg-surface-sunken",
	})
		.key(dashboard.id)
		.on("click", MetricDetailMessage.ClickedDashboard({ dashboardId: dashboard.id }))
		.children(
			Typography(h, { truncate: true }).children(dashboard.name),
			busy._tag === "Adding" && busy.dashboardId === dashboard.id
				? Spinner(h, "shrink-0", 14, true)
				: Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(
						countLabel(dashboard.widgetCount, "widget"),
					),
		)

const Body = (h: H, state: AddToDashboard, dashboards: ReadonlyArray<DashboardChoice>) =>
	h.div.class("space-y-4").children(
		dashboards.length > 0 &&
			h.div
				.class("space-y-1")
				.children(Arr.map(dashboards, (dashboard) => ChoiceRow(h, dashboard, state.busy))),
		HStack(h, { gap: "2" }).children(
			Input(h, { id: "metric-add-to-dashboard-name", size: "sm", className: "flex-1" })
				.attr("placeholder", "New dashboard name…")
				.value(state.newName)
				.on("input", ({ value }) => MetricDetailMessage.ChangedNewDashboardName({ value }))
				.on(
					"keydown",
					({ key }) => (key === "Enter" ? MetricDetailMessage.ClickedCreateDashboard() : undefined),
					{
						preventDefault: true,
					},
				),
			Button(
				h,
				{
					size: "sm",
					isDisabled: Str.trim(state.newName) === "" || state.busy._tag === "Adding",
					isLoading: state.busy._tag === "Creating",
				},
				["Create & add"],
			).on("click", MetricDetailMessage.ClickedCreateDashboard()),
		),
		state.error !== null &&
			ErrorState(h, {
				failure: state.error.failure,
				title: state.error.title,
				variant: "inline",
				className: "py-0",
			}),
	)

/** The dialog over the org's dashboards; a write in flight keeps it open. */
export const AddToDashboardDialog = (
	h: H,
	state: AddToDashboard,
	metricName: string,
	dashboards: ReadonlyArray<DashboardChoice>,
) =>
	Dialog(h, {
		key: ADD_TO_DASHBOARD_ID,
		props: { id: ADD_TO_DASHBOARD_ID, kind: "dialog", open: state.open, hasTrigger: false },
		onEmit: (event) =>
			event._tag === "RequestedClose" ? MetricDetailMessage.ClosedAddToDashboard() : undefined,
		view: (dialog) =>
			DialogPortal(h, dialog, { hasDescription: true })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", ADD_TO_DASHBOARD_ID).children("Add to dashboard"),
					DialogDescription(h, "dialog", ADD_TO_DASHBOARD_ID).children(
						"Adds the current query for ",
						Typography(h, { mono: true }).children(metricName),
						" as a chart widget.",
					),
				),
				DialogPanel(h, "dialog", ADD_TO_DASHBOARD_ID).children(Body(h, state, dashboards)),
			) ?? h.text(""),
	})
