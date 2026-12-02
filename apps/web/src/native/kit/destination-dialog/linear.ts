// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A `linear` destination's fields (Effect UI), as `page/alerts/destination/linear-fields-view`. */
import * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Field, FieldDescription, FieldError, type FieldIds, FieldLabel } from "@maple/views/kit/Field"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Select, selectLabelId, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { providerOf } from "../../../page/alerts/shared/providers"
import { denialReason } from "../../../page/kit/session-grants"
import { IDLE } from "./chat"
import { isUsable, type LinearStatus, type LinearTeam } from "./data"
import type { DestinationForm } from "./form"
import { type DestinationDialogModel, DestinationDialogMessage as Msg } from "./messages"

type H = Html.H<Msg>

export const TEAM_SELECT_ID = "destination-linear-team"

const IDS: FieldIds = {
	control: TEAM_SELECT_ID,
	label: selectLabelId(TEAM_SELECT_ID),
	error: `${TEAM_SELECT_ID}-error`,
	description: `${TEAM_SELECT_ID}-description`,
}

export type LinearFieldsInputs = Readonly<{
	status: AsyncResult.AsyncResult<LinearStatus, LoadFailure>
	teams: AsyncResult.AsyncResult<ReadonlyArray<LinearTeam>, LoadFailure>
	linear: DestinationDialogModel["linear"]
	form: DestinationForm
	isEditing: boolean
	grants: ReadonlyArray<Policy.Permission>
}>

const teamLabel = (team: LinearTeam): string => `${team.name} (${team.key})`

const Note = (h: H, text: string) => Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(text)

/** A re-read of a failed slot keeps the failure on screen, so the button shows it is working. */
const isRetrying = (inputs: LinearFieldsInputs): boolean =>
	(AsyncResult.isFailure(inputs.status) && inputs.status.waiting) ||
	(AsyncResult.isFailure(inputs.teams) && inputs.teams.waiting) ||
	(AsyncResult.isSuccess(inputs.status) && inputs.status.waiting)

const Retry = (h: H, inputs: LinearFieldsInputs, label: string) =>
	Button(h, { size: "sm", variant: "outline", isLoading: isRetrying(inputs) }, [label]).on(
		"click",
		Msg.ClickedLinearRetry(),
	)

const ConnectNote = (h: H, inputs: LinearFieldsInputs, isRevoked: boolean) => {
	const { linear } = inputs
	const accent = providerOf("linear")
	const isAllowed = Policy.can(inputs.grants, "integrations:manage")
	const connectButton = Button(h, { size: "sm", isLoading: linear.isConnecting, isDisabled: !isAllowed }, [
		isRevoked ? "Reconnect Linear" : "Connect Linear",
	])
		.attr(
			"style",
			styleText({
				background: accent.accent,
				"border-color": accent.accent,
				color: linear.isConnecting ? "transparent" : accent.accentOn,
			}),
		)
		.on("click", Msg.ClickedLinearConnect())
	return h.div.class("space-y-2 rounded-md border border-dashed border-border-subtle p-3").children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			!isAllowed
				? `Someone with ${Policy.permissions["integrations:manage"].label} can connect Linear on the Integrations page. Check again once they have.`
				: isRevoked
					? "Linear revoked Maple's access. Reconnect it, then pick a team here."
					: "Connect your Linear workspace, then pick the team issues open in.",
		),
		linear.connectNote !== null &&
			Typography(h, { size: "xs", tone: "destructive", as: "p" }).children(
				linear.connectNote === "Blocked"
					? "Allow pop-ups for Maple, then try again."
					: "Couldn't start the Linear connection. Try again.",
			),
		HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
			// A denial names who can connect.
			isAllowed ? connectButton : LockedControl(h, denialReason("integrations:manage"), connectButton),
			Retry(h, inputs, "Check again"),
		),
	)
}

const TeamField = (h: H, inputs: LinearFieldsInputs) => {
	const { form, teams: result } = inputs
	const teams = Option.getOrElse(AsyncResult.value(result), () => [])
	const isLoading = AsyncResult.isInitial(result) || (result.waiting && !AsyncResult.isFailure(result))
	const selected = Arr.findFirst(teams, (team) => team.id === form.linearTeamId)
	const placeholder = isLoading
		? "Loading teams…"
		: inputs.isEditing && form.linearTeamName !== ""
			? form.linearTeamName
			: "Pick a team"
	const entries = [
		{
			_tag: "Group" as const,
			label: "",
			items: Arr.map(teams, (team) => ({ value: team.id, label: teamLabel(team) })),
		},
	]
	return Field(h, { className: "items-stretch gap-1.5", state: IDLE }).children(
		FieldLabel(h, { ids: IDS, className: "text-xs", state: IDLE }).children("Linear team"),
		Select(h, {
			key: TEAM_SELECT_ID,
			props: { id: TEAM_SELECT_ID, value: form.linearTeamId, entries },
			onEmit: { ChangedValue: ({ value }) => Msg.PickedLinearTeam({ value }) },
			view: (select) =>
				h.div.class("contents").children(
					SelectView(h, select, {
						entries,
						labelledBy: IDS.label,
						className: "w-full",
						isDisabled: isLoading || teams.length === 0,
						renderValue: () =>
							Option.match(selected, {
								onNone: () => [Typography(h, { tone: "muted" }).children(placeholder)],
								onSome: (team) => [teamLabel(team)],
							}),
						renderItem: (option) => [option.label],
					}),
				),
		}),
		!isLoading && AsyncResult.isFailure(result)
			? [
					FieldError(h, { ids: IDS, className: "text-2xs", state: IDLE }).children(
						"Couldn't load your Linear teams",
					),
					Retry(h, inputs, "Try again"),
				]
			: !isLoading && teams.length === 0
				? [
						Note(h, "No teams in this Linear workspace. Create one in Linear, then try again."),
						Retry(h, inputs, "Refresh teams"),
					]
				: [],
		FieldDescription(h, { ids: IDS, className: "text-2xs", state: IDLE }).children(
			"Opens one issue per rule in this team, and comments when it fires again, changes severity or resolves. Reminders are not sent.",
		),
	)
}

/** The connection check, a connect prompt, or the team picker. */
export const LinearFields = (h: H, inputs: LinearFieldsInputs) => {
	const { status } = inputs
	if (AsyncResult.isInitial(status) || (status.waiting && Option.isNone(AsyncResult.value(status))))
		return Note(h, "Checking your Linear connection…")
	if (AsyncResult.isFailure(status) && Option.isNone(AsyncResult.value(status)))
		return h.div
			.class("space-y-2")
			.children(
				Typography(h, { size: "xs", tone: "destructive", as: "p" }).children(
					"Couldn't check your Linear connection. This may be a temporary issue.",
				),
				Retry(h, inputs, "Try again"),
			)
	const current = Option.getOrThrow(AsyncResult.value(status))
	if (!isUsable(current)) return ConnectNote(h, inputs, current.revoked)
	return TeamField(h, inputs)
}
