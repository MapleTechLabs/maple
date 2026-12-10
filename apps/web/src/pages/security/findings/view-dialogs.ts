// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** All findings' due-date policy and Linear issue dialogs (Effect UI), as `page/security/findings/view`. */
import {
	type AlertDestinationDocument,
	SECURITY_DUE_DAYS_MAX,
	type SecurityFindingLinearResponse,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { Field, type FieldState, FieldLabel } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Grid } from "@maple/views/kit/Grid"
import { Input } from "@maple/views/kit/Input"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { MultiSegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { DUE_SEVERITIES, policyOfDraft } from "./derive"
import { type DueSeverity, FindingsMessage as Msg, type FindingsModel, type PolicyDraft } from "./messages"

type H = Html.H<Msg>

const DUE_LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } satisfies Record<
	DueSeverity,
	string
>

const TICKET_TEAM_ID = "ticket-team"

const NO_STATE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: true,
	isFocused: false,
	isTouched: false,
}

const DaysField = (h: H, severity: DueSeverity, value: string) => {
	const ids = {
		control: `due-days-${severity}`,
		label: `due-days-${severity}-label`,
		error: `due-days-${severity}-error`,
	}
	return Field(h, { state: NO_STATE }).children(
		FieldLabel(h, { ids, state: NO_STATE }).children(`${DUE_LABEL[severity]} (days)`),
		Input(h, { id: ids.control, type: "number", size: "sm" })
			.attrs({ min: "1", max: `${SECURITY_DUE_DAYS_MAX}`, step: "1", "aria-labelledby": ids.label })
			.value(value)
			.on("input", ({ value: next }) => Msg.ChangedPolicyDays({ severity, value: next })),
	)
}

const DestinationsField = (
	h: H,
	destinations: ReadonlyArray<AlertDestinationDocument> | null,
	draft: PolicyDraft,
) =>
	VStack(h, { gap: "1.5" }).children(
		Typography(h, { size: "xs", weight: "medium" }).children("Tell when a finding becomes overdue"),
		destinations === null
			? Typography(h, { size: "xs", tone: "muted" }).children("Loading destinations…")
			: destinations.length === 0
				? Typography(h, { size: "xs", tone: "muted" }).children(
						"No alert destinations yet. Add one under Alerts to get overdue notices.",
					)
				: MultiSegmentedSelect(h, {
						options: Arr.map(destinations, (destination) => ({
							value: destination.id,
							label: destination.name,
							ariaLabel: destination.name,
						})),
						value: draft.destinationIds,
						onToggle: (destinationId) => Msg.ToggledOverdueDestination({ destinationId }),
						ariaLabel: "Overdue notice destinations",
						size: "sm",
					}),
	)

/** The org's due-date policy: days per severity, and where overdue notices go. */
export const PolicyDialog = (
	h: H,
	model: FindingsModel,
	destinations: ReadonlyArray<AlertDestinationDocument> | null,
) => {
	const draft = model.policyDraft
	return FormDialog(h, {
		id: "security-finding-policy",
		open: model.isPolicyOpen,
		onClose: Msg.ClosedPolicy(),
		title: "Due dates",
		description:
			"A finding is due this many days after it was first seen. Findings with no first sighting are due only when someone sets a date.",
		onSubmit: Msg.SubmittedPolicy(),
		submitLabel: "Save",
		isPending: model.isSavingPolicy,
		isSubmitDisabled: draft === null || policyOfDraft(draft) === null,
		fields:
			draft === null
				? []
				: [
						Grid(h, { cols: 2, gap: "3" }).children(
							...Arr.map(DUE_SEVERITIES, (severity) => DaysField(h, severity, draft[severity])),
						),
						DestinationsField(h, destinations, draft),
					],
	})
}

/** Files a Linear issue for one finding, in the team picked here. */
export const TicketDialog = (h: H, model: FindingsModel, linear: SecurityFindingLinearResponse | null) => {
	const teams = linear?.teams ?? []
	const ids = {
		control: selectControlId(TICKET_TEAM_ID),
		label: "ticket-team-label",
		error: "ticket-team-error",
	}
	return FormDialog(h, {
		id: "security-finding-ticket",
		open: model.isTicketOpen,
		onClose: Msg.ClosedTicket(),
		title: "Create Linear issue",
		description: model.ticketTarget?.title ?? "",
		onSubmit: Msg.SubmittedTicket(),
		submitLabel: "Create issue",
		isPending: model.isCreatingTicket,
		isSubmitDisabled: model.ticketTeamId === "",
		fields: [
			Field(h, { state: NO_STATE }).children(
				FieldLabel(h, { ids, state: NO_STATE }).children("Team"),
				SelectControl(h, {
					id: TICKET_TEAM_ID,
					value: model.ticketTeamId,
					labelledBy: ids.label,
					className: "w-full",
					entries: Arr.map(teams, (team) => selectOption(team.id, `${team.name} (${team.key})`)),
					onChange: (value) => Msg.ChangedTicketTeam({ teamId: value }),
				}),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"The issue gets the finding's severity as its priority, its due date, and a link back here.",
			),
		],
	})
}
