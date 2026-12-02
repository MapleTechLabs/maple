// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The side sheet: one incident or maintenance with its actions and updates, or Add monitors. */
import type { StatusPageIncidentImpact } from "@maple/domain"
import type { V2StatusPageIncident } from "@maple/domain/http/v2"
import type { View } from "@effect/ui"
import { INCIDENT_STATUS_LABEL } from "@maple/status-page"
import { failureMessage, type LoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr } from "effect"
import { IMPACT_LABEL, IMPACT_TONE, isOpenIncident } from "../../../../page/status-pages/shared/derive"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { WindowLine } from "../marks"
import { PickerView } from "../shared/PickerView"
import { checkedRows, hasRowIssues } from "../shared/picker"
import { UpdateBody } from "../UpdateBody"
import { ADD_PICKER_ID } from "./components"
import { EditorMessage as Msg } from "./messages"
import { componentsOf, type Ctx, grantsModel, monitorsOf } from "./reads"
import type { H, TimeInputs } from "./view"

export const FailureAlert = (h: H, title: string, failure: LoadFailure | null) =>
	failure !== null &&
	Alert(h, { variant: "crit", size: "sm" }).children(
		Icon(h, "CircleXmarkIcon"),
		AlertTitle(h).children(title),
		AlertDescription(h).children(failureMessage(failure)),
	)

const impactBadgeVariant = (impact: StatusPageIncidentImpact) =>
	IMPACT_TONE[impact] === "neutral" ? "muted" : IMPACT_TONE[impact]

/** An open incident can be published, updated and closed; any incident can have its details edited. */
const IncidentActions = (h: H, c: Ctx, incident: V2StatusPageIncident) => {
	const isOpen = isOpenIncident(incident)
	const post = (
		label: string,
		message: Msg,
		options: Readonly<{ variant?: "outline"; isLoading?: boolean }> = {},
	) =>
		GatedControl(h, grantsModel(c), "status_page_incidents:post", (isDisabled) =>
			Button(h, { size: "sm", isDisabled, ...options }, [label]).on("click", message),
		)
	return HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
		isOpen &&
			!incident.published &&
			post("Publish", Msg.ClickedPublishIncident({ incidentId: incident.id }), {
				isLoading: c.model.publishingIncidentIds.includes(incident.id),
			}),
		isOpen &&
			post("Post update", Msg.ClickedPostUpdate({ incidentId: incident.id, isResolving: false }), {
				variant: "outline",
			}),
		isOpen &&
			post(
				incident.kind === "incident" ? "Resolve" : "Complete",
				Msg.ClickedPostUpdate({ incidentId: incident.id, isResolving: true }),
				{ variant: "outline" },
			),
		post("Edit details", Msg.ClickedEditIncident({ incidentId: incident.id }), { variant: "outline" }),
	)
}

/** The sheet's heading line: status, impact, and whether visitors can see it yet. */
const IncidentBadges = (h: H, incident: V2StatusPageIncident) =>
	HStack(h, { gap: "1.5", wrap: true }).children(
		Badge(h, { variant: isOpenIncident(incident) ? "info" : "muted" }).children(
			INCIDENT_STATUS_LABEL[incident.status],
		),
		incident.kind === "incident" &&
			Badge(h, { variant: impactBadgeVariant(incident.impact) }).children(
				`${IMPACT_LABEL[incident.impact]} impact`,
			),
		!incident.published && Badge(h, { variant: "meta" }).children("Draft, not public"),
	)

const DeleteIncidentAction = (h: H, c: Ctx, incident: V2StatusPageIncident) =>
	h.div
		.class("border-t pt-4")
		.children(
			GatedControl(h, grantsModel(c), "status_page_incidents:post", (isDisabled) =>
				Button(h, { size: "sm", variant: "destructive-outline", isDisabled }, [
					incident.kind === "incident" ? "Delete incident" : "Delete maintenance",
				]).on("click", Msg.ClickedDeleteIncident({ incidentId: incident.id })),
			),
		)

/** What the sheet shows for an incident or maintenance: where it stands, what to do next, its updates. */
export const IncidentSheetBody = (h: H, c: Ctx, incident: V2StatusPageIncident, time: TimeInputs) => {
	const names = Arr.map(
		Arr.filter(componentsOf(c), (component) => incident.component_ids.includes(component.id)),
		(component) => component.name,
	)
	const window = WindowLine(h, incident, time.timeZone)
	const line: ReadonlyArray<View.Content<Msg> | string> = [
		names.length === 0 ? "No components named" : Arr.join(names, ", "),
		...(window === null ? [] : [" · ", ...window]),
		...(incident.kind === "maintenance" && isOpenIncident(incident)
			? [incident.auto_complete ? " · completes on its own" : " · you complete it"]
			: []),
	]
	return [
		VStack(h, { gap: "5" }).children(
			VStack(h, { gap: "2" }).children(
				IncidentBadges(h, incident),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(line),
			),
			IncidentActions(h, c, incident),
			VStack(h, { gap: "2", as: "section" })
				.attr("aria-label", "Updates")
				.children(
					Eyebrow(h, { as: "h3" }, ["Updates"]),
					h.ol.class(vstackClass({ gap: "3" })).children(
						Arr.map(incident.updates, (update) =>
							VStack(h, { gap: "1", as: "li", className: "border-l pl-3" })
								.key(update.id)
								.children(
									Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
										Typography(h, { tone: "foreground", weight: "medium" }).children(
											INCIDENT_STATUS_LABEL[update.status],
										),
										" · ",
										RelativeTime(h, {
											value: update.created_at,
											nowMs: time.nowMs,
											timeZone: time.timeZone,
										}),
									),
									UpdateBody(h, update.body),
								),
						),
					),
				),
			DeleteIncidentAction(h, c, incident),
		),
	]
}

/** Add monitors: the builder's checklist of the monitors not on the page yet. */
export const AddSheetBody = (h: H, c: Ctx) => [
	PickerView(h, {
		picker: c.model.addPicker,
		monitors: monitorsOf(c),
		toMessage: (message) => Msg.GotAddPickerMessage({ message }),
		idPrefix: ADD_PICKER_ID,
		// Locked while a URL is being monitored: its completion submits what is ticked.
		isDisabled: c.model.isAddingComponents || c.model.addPicker.isCreatingMonitor,
		isOrderable: false,
	}),
]

export const AddSheetSubmit = (h: H, c: Ctx) => {
	const count = checkedRows(c.model.addPicker).length
	return Button(
		h,
		{
			isLoading: c.model.isAddingComponents,
			isDisabled: count === 0 || hasRowIssues(c.model.addPicker) || c.model.addPicker.isCreatingMonitor,
		},
		[count <= 1 ? "Add component" : `Add ${count} components`],
	).on("click", Msg.ClickedSubmitAdd())
}
