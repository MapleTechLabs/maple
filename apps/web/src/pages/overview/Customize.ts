// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { CardButton } from "@maple/views/kit/CardButton"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogDescription, DialogHeader, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { Card } from "@maple/views/kit/Card"
import { IconButton } from "@maple/views/kit/IconButton"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { activeDays, type SectionId } from "../../data/overview-layout"
import { OverviewMessage as Msg } from "./messages"
import type { Home, HomeModel } from "./home"

type H = Html.H<Msg>
export const sections = {
	services: ["Services", "PulseIcon", "Request rates, errors and latency"],
	cost: ["Cloud cost", "ChartLineIcon", "Daily spend and changes by provider"],
	infra: ["Infrastructure health", "ServerIcon", "Resource health and recent findings"],
	reviews: ["Code reviews", "PullRequestIcon", "Recent pull requests, findings and fixes"],
	deployments: ["Deployments", "RocketIcon", "Latest releases and affected services"],
	web: ["Web analytics", "GlobeIcon", "Visitors, sessions and bounce rate"],
	errors: ["Error groups", "CircleWarningIcon", "The most frequent open issues"],
	agents: ["Agent sessions", "SquareSparkleIcon", "Recent sessions, tokens and tool errors"],
	telemetry: ["Telemetry", "LayersIcon", "Ingest totals and detailed signal charts"],
} as const satisfies Record<SectionId, readonly [string, IconName, string]>

const reason = (home: Home, id: SectionId) => {
	const days = activeDays(home.state, id)
	if (days > 0) return `Used on ${days} of the last 14 days`
	if (!home.available.includes(id)) return sections[id][2]
	switch (id) {
		case "cost":
			return "Cloud spend has synced"
		case "infra":
			return "Infrastructure sources are reporting"
		case "reviews":
			return "Pull request reviews are enabled"
		case "web":
			return "Web sessions are reporting"
		default:
			return sections[id][2]
	}
}

const missingWidgets = (home: Home) => Arr.filter(home.allowed, (id) => !home.order.includes(id))

export const CustomizeActions = (h: H, home: Home) =>
	HStack(h, { gap: "2", wrap: true, justify: "end" }).children(
		Button(h, { variant: "ghost", size: "sm" }, ["Cancel"]).on("click", Msg.CancelledCustomize()),
		Button(h, { variant: "outline", size: "sm", isDisabled: missingWidgets(home).length === 0 }, [
			Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
			"Add widget",
		]).on("click", Msg.SetPickerOpen({ open: true })),
		Button(h, { size: "sm" }, [Icon(h, "CheckIcon").attr("data-icon", "inline-start"), "Done"])
			.attr("aria-label", "Done editing")
			.on("click", Msg.SavedCustomize()),
	)

const pickerId = "overview-widget-picker"
const WidgetPicker = (h: H, open: boolean, home: Home) =>
	Dialog(h, {
		key: pickerId,
		props: { id: pickerId, kind: "dialog", open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.SetPickerOpen({ open: false }) : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "sm:max-w-2xl" })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", pickerId).children("Add widget"),
					DialogDescription(h, "dialog", pickerId).children(
						"Choose a widget to add to your overview.",
					),
				),
				h.div
					.class("grid max-h-[60vh] grid-cols-1 gap-3 overflow-y-auto p-4 sm:grid-cols-2")
					.children(
						Arr.map(missingWidgets(home), (id) => {
							const [title, icon, description] = sections[id]
							return CardButton(h, { className: "flex items-start gap-3 p-4 text-left" })
								.key(id)
								.on("click", Msg.EditedSection({ id, action: "add" }))
								.children(
									Icon(h, icon, {
										size: 18,
										className: "mt-0.5 shrink-0 text-muted-foreground",
									}),
									VStack(h, { gap: "1", grow: true }).children(
										Typography(h, { size: "ui", weight: "medium" }).children(title),
										Typography(h, { size: "xs", tone: "muted" }).children(description),
									),
									Icon(h, "PlusIcon", {
										size: 14,
										className: "mt-0.5 shrink-0 text-muted-foreground",
									}),
								)
						}),
					),
			) ?? h.text(""),
	})

export const WidgetControls = (h: H, home: Home, id: SectionId, wide: boolean) => {
	const position = home.order.indexOf(id)
	const count = home.order.length
	const title = sections[id][0]
	const move = (action: "up" | "down" | "remove", label: string, icon: IconName, isDisabled: boolean) =>
		IconButton(
			h,
			{
				label: `${label} ${title}`,
				isDisabled,
				variant: "ghost",
				className: "size-7 pointer-coarse:size-11",
			},
			[Icon(h, icon, { size: 15 })],
		).on("click", Msg.EditedSection({ id, action }))

	return HStack(h, { className: "shrink-0" }).children(
		wide ? null : move("up", "Move up", "ChevronUpIcon", position === 0),
		wide ? null : move("down", "Move down", "ChevronDownIcon", position === count - 1),
		move("remove", "Remove", "XmarkIcon", count === 1),
	)
}

export const EditOverview = (h: H) =>
	Button(h, { size: "sm", variant: "outline" }, [Icon(h, "PencilIcon", { size: 14 }), "Edit"])
		.attr("aria-label", "Edit dashboard")
		.on("click", Msg.ClickedCustomize())

export const OverviewDescription = (h: H, model: HomeModel, home: Home, hasFilters: boolean) => {
	const hint = hasFilters ? "Filters apply to services and telemetry charts." : undefined
	if (!home.ready) return hint
	return HStack(h, { as: "span", wrap: true, className: "gap-x-3 gap-y-1" }).children(
		hint,
		TextLinkButton(h, { tone: "muted", size: "ui", className: "gap-1.5" })
			.children(
				Icon(h, "CircleInfoIcon", { size: 14 }),
				home.state.layout.order === null ? "Why these sections?" : "Your layout",
			)
			.attr("aria-expanded", model.explaining ? "true" : "false")
			.on("click", Msg.ToggledExplanation()),
	)
}

export const Customize = (h: H, model: HomeModel, home: Home) => {
	if (!home.ready) return null
	const draft = model.draft
	if (draft)
		return HStack(h, { justify: "between", wrap: true, gap: "3" }).children(
			HStack(h, { gap: "3", wrap: true }).children(
				HStack(h, { gap: "2" }).children(
					...SwitchControl(h, {
						id: "overview-tips",
						inputId: "overview-tips-input",
						isChecked: draft.suggestions,
						labelledBy: "overview-tips-label",
						onToggle: Msg.ToggledSuggestions(),
					}),
					Typography(h, { size: "ui" }).id("overview-tips-label").children("Feature suggestions"),
				),
				draft.suggestions && draft.dismissed.length > 0
					? TextLinkButton(h, { size: "xs" })
							.children("Restore dismissed suggestions")
							.on("click", Msg.RestoredSuggestions())
					: null,
			),
			draft.order === null
				? null
				: TextLinkButton(h, { size: "ui", tone: "muted" })
						.children("Restore suggested layout")
						.on("click", Msg.RestoredDefaults()),
			WidgetPicker(h, model.pickerOpen, home),
		)
	return model.explaining
		? Card(h, "gap-2 p-4").children(
				Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
					home.state.layout.order !== null
						? "Your saved layout applies to this workspace in this browser."
						: home.state.visits.length === 0
							? "Starting with your connected sources and available telemetry."
							: "The areas you used on the most days in the last 14 days appear first. Visits count once per day on this device.",
				),
				Arr.map(home.order, (id) =>
					HStack(h, { wrap: true, justify: "between", className: "gap-x-4" })
						.key(id)
						.children(
							h.span.children(sections[id][0]),
							Typography(h, { tone: "muted", size: "xs" }).children(reason(home, id)),
						),
				),
			)
		: null
}
