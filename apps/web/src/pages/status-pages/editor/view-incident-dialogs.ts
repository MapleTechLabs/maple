// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Post incident and Post update: write it, then review how it reads and what it changes on the
 * page before it goes out. Edit details opens on its own, or over Post update.
 */
import { StatusPageIncidentImpact, type StatusPageIncidentStatus } from "@maple/domain"
import type { V2StatusPage, V2StatusPageIncident } from "@maple/domain/http/v2"
import { INCIDENT_STATUS_LABEL } from "@maple/status-page"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { AccentCard } from "@maple/views/kit/AccentCard"
import { Button } from "@maple/views/kit/Button"
import type { DialogParts } from "@maple/views/kit/DialogView"
import { DialogFooter, DialogFooterHint, DialogPanel } from "@maple/views/kit/DialogView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FormDialog, FormDialogForm } from "@maple/views/kit/FormDialog"
import { Grid } from "@maple/views/kit/Grid"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { DateTime, Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	closingStatus,
	IMPACT_LABEL,
	IMPACT_TONE,
	statusChanges,
	STATUSES_OF_KIND,
} from "../model/shared/derive"
import {
	editableTimes,
	endedIssue,
	incidentEditIssues,
	incidentIssues,
	localToIso,
	updateBodyLengthIssue,
	type UpdateForm,
	updateStatusIssue,
} from "../model/shared/form"
import { RelativeTime } from "../../../kit/RelativeTime"
import { WindowLine } from "../marks"
import { SelectField, TextareaField, TextField } from "../shared/Fields"
import { UpdateBody } from "../UpdateBody"
import {
	affectsLine,
	ChangesList,
	ComponentChecklist,
	componentNamesOf,
	DIALOG_CLASS,
	EndChoice,
	impactOptionDot,
	joined,
	MESSAGE_HINT,
	PreviewCard,
	ReviewSection,
	StepDialog,
	StepHeader,
} from "./incident-dialog-parts"
import { EditorMessage as Msg } from "./messages"
import type { EditorModel } from "./model"
import { componentsOf, type Ctx, incidentsOf, monitorsOf, pageUrlOf } from "./reads"
import type { H, TimeInputs } from "./view"
import { FailureAlert } from "./view-panel"

const COMPOSE_ID = "status-page-compose"
const UPDATE_ID = "status-page-update"
const EDIT_ID = "status-page-edit-incident"

const statusEntries = (kind: V2StatusPageIncident["kind"]) =>
	Arr.map(
		Arr.filter(STATUSES_OF_KIND[kind], (status) => status !== closingStatus(kind)),
		(status) => ({ value: status, label: INCIDENT_STATUS_LABEL[status] }),
	)

const IMPACT_ENTRIES = Arr.map(StatusPageIncidentImpact.literals, (impact) => ({
	value: impact,
	label: IMPACT_LABEL[impact],
}))

/** "Acme Status · status.maple.dev/s/<org key>/acme": the page and where visitors read it. */
const pageLine = (c: Ctx, page: V2StatusPage): ReadonlyArray<string> => {
	const url = Option.getOrNull(pageUrlOf(c, page))
	return url === null ? [page.name] : [page.name, " · ", Str.replace(/^https?:\/\//u, "")(url)]
}

const ComposeWrite = (h: H, c: Ctx, page: V2StatusPage, time: TimeInputs, dialog: DialogParts) => {
	const { timeZone } = time
	const form = c.model.incidentForm
	const isMaintenance = form.kind === "maintenance"
	const issues = incidentIssues(form, timeZone, time.nowMs)
	const issue = issues.title ?? issues.body ?? issues.window ?? issues.started
	return [
		StepHeader(h, COMPOSE_ID, {
			step: "write",
			title: isMaintenance ? "Schedule maintenance" : "Post incident",
			description: pageLine(c, page),
		}),
		FormDialogForm(h, Msg.SubmittedIncidentWrite()).children(
			DialogPanel(h, "dialog", COMPOSE_ID).children(
				VStack(h, { gap: "4" }).children(
					SegmentedSelect(h, {
						size: "sm",
						ariaLabel: "Kind",
						className: "self-start",
						value: form.kind,
						onChange: (kind) => Msg.ChangedIncidentKind({ kind }),
						options: [
							{ value: "incident", label: "Incident" },
							{ value: "maintenance", label: "Maintenance" },
						],
					}),
					TextField(h, {
						id: "status-page-incident-title-field",
						label: "Title",
						value: form.title,
						placeholder: isMaintenance ? "Database upgrade" : "Elevated API errors",
						onInput: (value) => Msg.ChangedIncidentField({ field: "title", value }),
					}),
					!isMaintenance &&
						Grid(h, { sm: 2, gap: "4" }).children(
							SelectField(h, {
								id: "status-page-incident-status",
								label: "Status",
								value: form.status,
								entries: statusEntries(form.kind),
								onInput: (value) => Msg.ChangedIncidentField({ field: "status", value }),
							}),
							SelectField(h, {
								id: "status-page-incident-impact",
								label: "Impact",
								value: form.impact,
								entries: IMPACT_ENTRIES,
								optionIcon: (value) => impactOptionDot(h, value),
								onInput: (value) => Msg.ChangedIncidentField({ field: "impact", value }),
							}),
						),
					!isMaintenance &&
						Grid(h, { sm: 2, gap: "4" }).children(
							TextField(h, {
								id: "status-page-incident-started",
								label: "Started",
								type: "datetime-local",
								value: form.startedAt,
								hint: `Leave empty if it started now. Times are in ${timeZone}.`,
								error: issues.started,
								onInput: (value) => Msg.ChangedIncidentField({ field: "startedAt", value }),
							}),
						),
					isMaintenance &&
						Grid(h, { sm: 2, gap: "4" }).children(
							TextField(h, {
								id: "status-page-incident-start",
								label: "Starts",
								type: "datetime-local",
								value: form.scheduledStart,
								hint: "Now or earlier puts it in progress as you publish.",
								onInput: (value) =>
									Msg.ChangedIncidentField({ field: "scheduledStart", value }),
							}),
							TextField(h, {
								id: "status-page-incident-end",
								label: "Ends",
								type: "datetime-local",
								value: form.scheduledEnd,
								hint: `Times are in ${timeZone}.`,
								onInput: (value) =>
									Msg.ChangedIncidentField({ field: "scheduledEnd", value }),
							}),
						),
					isMaintenance &&
						EndChoice(h, {
							name: "status-page-incident-auto-complete",
							autoComplete: form.autoComplete,
							onChange: (autoComplete) => Msg.ChangedIncidentAutoComplete({ autoComplete }),
						}),
					ComponentChecklist(h, c, {
						checkedIds: form.componentIds,
						idPrefix: "status-page-incident-component",
						onToggle: (componentId) => Msg.ToggledIncidentComponent({ componentId }),
					}),
					TextareaField(h, {
						id: "status-page-incident-body",
						label: "Message",
						value: form.body,
						controlClassName: "min-h-30",
						placeholder: isMaintenance
							? "We are upgrading the primary database. Expect brief read-only periods."
							: "We are looking into elevated error rates on the API.",
						hint: MESSAGE_HINT,
						error: updateBodyLengthIssue(form.body),
						onInput: (value) => Msg.ChangedIncidentField({ field: "body", value }),
					}),
				),
			),
			DialogFooter(h, "dialog").children(
				DialogFooterHint(h, issue ?? "Nothing is public until you confirm on the next step."),
				dialog.close(Button(h, { variant: "outline" }, ["Cancel"])),
				Button(h, { type: "submit", isDisabled: issue !== null }, ["Review"]),
			),
		),
	]
}

const rangeLabel = (iso: string, timeZone: string): string =>
	formatTimestampInTimezone(iso, { timeZone, style: "range" })

/** What the maintenance does on its own, from the window as typed. */
const scheduleNote = (
	start: string,
	end: string,
	status: StatusPageIncidentStatus,
	autoComplete: boolean,
	timeZone: string,
): string | null =>
	Option.match(Option.all([localToIso(start, timeZone), localToIso(end, timeZone)]), {
		onNone: () => null,
		onSome: ([from, to]) => {
			const window = `Starts ${rangeLabel(from, timeZone)} and ends ${rangeLabel(to, timeZone)} (${timeZone}).`
			if (status === "in_progress")
				return autoComplete
					? `In progress now, ends ${rangeLabel(to, timeZone)} (${timeZone}). It moves to Completed on its own at the end; subscribers see that update.`
					: `In progress now, ends ${rangeLabel(to, timeZone)} (${timeZone}). It stays In progress past the end until someone completes it.`
			return autoComplete
				? `${window} It moves to In progress at the start and to Completed at the end on its own; subscribers see both updates.`
				: `${window} It moves to In progress at the start on its own and stays there past the end until someone completes it.`
		},
	})

/** "Oct 28, 14:00 to 16:00", from the window as typed. */
const draftWindow = (start: string, end: string, timeZone: string): ReadonlyArray<string> =>
	Option.match(Option.all([localToIso(start, timeZone), localToIso(end, timeZone)]), {
		onNone: () => [],
		onSome: ([from, to]) => [`${rangeLabel(from, timeZone)} to ${rangeLabel(to, timeZone)}`],
	})

const ComposeReview = (h: H, c: Ctx, time: TimeInputs) => {
	const form = c.model.incidentForm
	const isMaintenance = form.kind === "maintenance"
	const isCreating = c.model.isCreatingIncident
	const incidents = incidentsOf(c)
	const changes = statusChanges({
		components: componentsOf(c),
		monitors: monitorsOf(c),
		before: incidents,
		after: [
			...incidents,
			{
				published: true,
				kind: form.kind,
				status: form.status,
				impact: form.impact,
				component_ids: form.componentIds,
			},
		],
	})
	const schedule = isMaintenance
		? scheduleNote(form.scheduledStart, form.scheduledEnd, form.status, form.autoComplete, time.timeZone)
		: null
	const started = isMaintenance ? Option.none() : localToIso(form.startedAt, time.timeZone)
	const isScheduling =
		isMaintenance &&
		Option.match(localToIso(form.scheduledStart, time.timeZone), {
			onNone: () => false,
			onSome: (start) => start > DateTime.formatIso(DateTime.makeUnsafe(time.nowMs)),
		})
	return [
		StepHeader(h, COMPOSE_ID, { step: "review", title: "Review before publishing" }),
		DialogPanel(h, "dialog", COMPOSE_ID).children(
			VStack(h, { gap: "5" }).children(
				ReviewSection(
					h,
					"On the page",
					PreviewCard(h, {
						title: Str.trim(form.title),
						status: form.status,
						tone: isMaintenance ? "info" : IMPACT_TONE[form.impact],
						body: form.body,
						meta: joined([
							affectsLine(c, form.componentIds),
							...(isMaintenance
								? [draftWindow(form.scheduledStart, form.scheduledEnd, time.timeZone)]
								: []),
							...Option.match(started, {
								onNone: () => [],
								onSome: (at) => [[`Started ${rangeLabel(at, time.timeZone)}`]],
							}),
							["Posted just now"],
						]),
					}),
				),
				schedule !== null &&
					ReviewSection(
						h,
						"Schedule",
						Typography(h, { size: "sm", tone: "muted", as: "p" }).children(schedule),
					),
				ReviewSection(h, "What changes when you publish", ChangesList(h, changes)),
				FailureAlert(
					h,
					isMaintenance ? "Couldn't schedule it" : "Couldn't open the incident",
					c.model.incidentFailure,
				),
			),
		),
		DialogFooter(h, "dialog").children(
			Button(h, { variant: "outline", className: "sm:me-auto", isDisabled: isCreating }, ["Back"]).on(
				"click",
				Msg.ClickedIncidentBack(),
			),
			Button(
				h,
				{ variant: "outline", isLoading: isCreating && !form.isPublished, isDisabled: isCreating },
				["Save as draft"],
			).on("click", Msg.SubmittedIncident({ isPublished: false })),
			Button(h, { isLoading: isCreating && form.isPublished, isDisabled: isCreating }, [
				isScheduling ? "Schedule" : "Publish",
			]).on("click", Msg.SubmittedIncident({ isPublished: true })),
		),
	]
}

const ComposeDialog = (h: H, c: Ctx, page: V2StatusPage, time: TimeInputs) =>
	StepDialog(h, {
		id: COMPOSE_ID,
		open: c.model.isComposeOpen,
		onClose: Msg.RequestedCloseCompose(),
		hasDescription: c.model.composeStep === "write",
		content: (dialog) =>
			c.model.composeStep === "write"
				? ComposeWrite(h, c, page, time, dialog)
				: ComposeReview(h, c, time),
	})

/** "Identified for 24m": the status and how long it has held, from the updates that set it. */
const StatusSince = (h: H, incident: V2StatusPageIncident, time: TimeInputs) => {
	const since = Arr.last(Arr.takeWhile(incident.updates, (update) => update.status === incident.status))
	return RelativeTime(h, {
		value: Option.match(since, {
			onNone: () => incident.started_at,
			onSome: (update) => update.created_at,
		}),
		nowMs: time.nowMs,
		timeZone: time.timeZone,
		variant: "short",
		prefix: `${INCIDENT_STATUS_LABEL[incident.status]} for`,
	})
}

const UpdateWrite = (
	h: H,
	c: Ctx,
	incident: V2StatusPageIncident,
	form: UpdateForm,
	time: TimeInputs,
	dialog: DialogParts,
) => {
	const last = incident.updates[0]
	const names = componentNamesOf(c, incident.component_ids)
	const tooLong = updateBodyLengthIssue(form.body)
	const ended = endedIssue(form, incident.started_at, time.timeZone, time.nowMs)
	const isClosing = form.status === closingStatus(form.kind)
	return [
		StepHeader(h, UPDATE_ID, {
			step: "write",
			title: "Post update",
			description: joined([
				[incident.title],
				[StatusSince(h, incident, time)],
				...(names.length === 0 ? [] : [[Arr.join(names, ", ")]]),
			]),
		}),
		FormDialogForm(h, Msg.SubmittedUpdateWrite()).children(
			DialogPanel(h, "dialog", UPDATE_ID).children(
				VStack(h, { gap: "4" }).children(
					last !== undefined &&
						AccentCard(h, { tone: "neutral", size: "sm" }).children(
							HStack(h, { gap: "1.5" }).children(
								Eyebrow(h, {}, ["Last update"]),
								Typography(h, { size: "2xs", tone: "muted" }).children(
									"· ",
									RelativeTime(h, {
										value: last.created_at,
										nowMs: time.nowMs,
										timeZone: time.timeZone,
									}),
								),
							),
							UpdateBody(h, last.body, "line-clamp-3"),
						),
					VStack(h, { gap: "1.5" }).children(
						Typography(h, { size: "xs", tone: "muted" }).children("Status"),
						SegmentedSelect(h, {
							ariaLabel: "Status",
							size: "sm",
							className: "self-start",
							value: form.status,
							onChange: (value) => Msg.ChangedUpdateField({ field: "status", value }),
							// A status the API would refuse stays shown, locked with the reason.
							options: Arr.map(STATUSES_OF_KIND[form.kind], (status) => {
								const lockedReason = updateStatusIssue(incident, status, time.nowMs)
								return {
									value: status,
									label: INCIDENT_STATUS_LABEL[status],
									...(lockedReason !== null && { lockedReason }),
								}
							}),
						}),
						isClosing &&
							Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
								"This closes it on the page.",
							),
					),
					isClosing &&
						Grid(h, { sm: 2, gap: "4" }).children(
							TextField(h, {
								id: "status-page-update-ended",
								label: "Ended",
								type: "datetime-local",
								value: form.endedAt,
								hint: `Leave empty if it ended now. Times are in ${time.timeZone}.`,
								error: ended,
								onInput: (value) => Msg.ChangedUpdateField({ field: "endedAt", value }),
							}),
						),
					TextareaField(h, {
						id: "status-page-update-body",
						label: "Message",
						value: form.body,
						controlClassName: "min-h-25",
						hint: MESSAGE_HINT,
						error: tooLong,
						onInput: (value) => Msg.ChangedUpdateField({ field: "body", value }),
					}),
					TextLinkButton(h, { tone: "muted", className: "self-start underline" })
						.on("click", Msg.ClickedEditIncident({ incidentId: incident.id }))
						.children("Change title, impact, times or components"),
				),
			),
			DialogFooter(h, "dialog").children(
				dialog.close(Button(h, { variant: "outline" }, ["Cancel"])),
				Button(
					h,
					{
						type: "submit",
						isDisabled: Str.trim(form.body) === "" || tooLong !== null || ended !== null,
					},
					["Review"],
				),
			),
		),
	]
}

type ReviewState = Extract<EditorModel["updateForm"], { readonly _tag: "Reviewing" | "Posting" | "Failed" }>

const UpdateReview = (h: H, c: Ctx, incident: V2StatusPageIncident, state: ReviewState, time: TimeInputs) => {
	const form = state.form
	const isPosting = state._tag === "Posting"
	const incidents = incidentsOf(c)
	const changes = statusChanges({
		components: componentsOf(c),
		monitors: monitorsOf(c),
		before: incidents,
		after: Arr.map(incidents, (row) => (row.id === incident.id ? { ...row, status: form.status } : row)),
	})
	const window = WindowLine(h, incident, time.timeZone)
	const endedAt =
		form.status === closingStatus(form.kind) ? localToIso(form.endedAt, time.timeZone) : Option.none()
	return [
		StepHeader(h, UPDATE_ID, { step: "review", title: "Review before publishing" }),
		DialogPanel(h, "dialog", UPDATE_ID).children(
			VStack(h, { gap: "5" }).children(
				ReviewSection(
					h,
					"On the page",
					PreviewCard(h, {
						title: incident.title,
						status: form.status,
						tone: incident.kind === "maintenance" ? "info" : IMPACT_TONE[incident.impact],
						body: form.body,
						meta: joined([
							affectsLine(c, incident.component_ids),
							...(window === null ? [] : [window]),
							...Option.match(endedAt, {
								onNone: () => [],
								onSome: (at) => [[`Ended ${rangeLabel(at, time.timeZone)}`]],
							}),
							["Posted just now"],
						]),
					}),
				),
				ReviewSection(h, "What changes", ChangesList(h, changes)),
				FailureAlert(h, "Couldn't post the update", state._tag === "Failed" ? state.failure : null),
			),
		),
		DialogFooter(h, "dialog").children(
			Button(h, { variant: "outline", className: "sm:me-auto", isDisabled: isPosting }, ["Back"]).on(
				"click",
				Msg.ClickedUpdateBack(),
			),
			Button(h, { isLoading: isPosting }, ["Publish update"]).on("click", Msg.SubmittedUpdate()),
		),
	]
}

const UpdateDialog = (h: H, c: Ctx, time: TimeInputs) => {
	const state = c.model.updateForm
	const incident =
		state._tag === "Closed"
			? undefined
			: Option.getOrUndefined(Arr.findFirst(incidentsOf(c), (row) => row.id === state.form.incidentId))
	return StepDialog(h, {
		id: UPDATE_ID,
		open: c.model.isUpdateOpen,
		onClose: Msg.RequestedCloseUpdate(),
		hasDescription: state._tag === "Writing",
		nestedDialogs: c.model.isEditIncidentOpen ? 1 : 0,
		content: (dialog) =>
			state._tag === "Closed" || incident === undefined
				? []
				: state._tag === "Writing"
					? UpdateWrite(h, c, incident, state.form, time, dialog)
					: UpdateReview(h, c, incident, state, time),
	})
}

/** The start and end Edit details offers, side by side; the last one carries the zone or the error. */
const TimeFields = (
	h: H,
	form: NonNullable<EditorModel["incidentEdit"]>,
	error: string | null,
	timeZone: string,
) => {
	const editable = editableTimes(form)
	const isMaintenance = form.kind === "maintenance"
	const fields = [
		...(editable.start
			? [{ field: "start" as const, label: isMaintenance ? "Starts" : "Started", value: form.start }]
			: []),
		...(editable.end
			? [{ field: "end" as const, label: isMaintenance ? "Ends" : "Ended", value: form.end }]
			: []),
	]
	return (
		fields.length > 0 &&
		Grid(h, { sm: 2, gap: "4" }).children(
			Arr.map(fields, (entry, index) =>
				TextField(h, {
					id: `status-page-incident-edit-${entry.field}`,
					label: entry.label,
					type: "datetime-local",
					value: entry.value,
					...(index === Num.decrement(fields.length)
						? {
								hint: isMaintenance
									? `Times are in ${timeZone}. It moves to In progress on its own at the start.`
									: `Times are in ${timeZone}.`,
								error,
							}
						: undefined),
					onInput: (value) => Msg.ChangedIncidentEditField({ field: entry.field, value }),
				}),
			),
		)
	)
}

/** Title, impact, times and components, changed in place: saving posts no update. */
const EditDialog = (h: H, c: Ctx, time: TimeInputs) => {
	const form = c.model.incidentEdit
	const issues = form === null ? null : incidentEditIssues(form, time.timeZone, time.nowMs)
	const isBlank = issues === null || issues.title !== null
	return FormDialog(h, {
		id: EDIT_ID,
		open: c.model.isEditIncidentOpen,
		onClose: Msg.RequestedCloseEditIncident(),
		title: "Edit details",
		description: "Saved without posting an update. To tell visitors what changed, post one.",
		onSubmit: Msg.SubmittedIncidentEdit(),
		submitLabel: "Save changes",
		isPending: c.model.isSavingIncident,
		isSubmitDisabled: isBlank || (issues?.times ?? null) !== null,
		isNested: c.model.isUpdateOpen,
		className: DIALOG_CLASS,
		fields:
			form === null
				? []
				: [
						TextField(h, {
							id: "status-page-incident-edit-title",
							label: "Title",
							value: form.title,
							error: isBlank ? "Add a title." : null,
							onInput: (value) => Msg.ChangedIncidentEditField({ field: "title", value }),
						}),
						form.kind === "incident" &&
							SelectField(h, {
								id: "status-page-incident-edit-impact",
								label: "Impact",
								value: form.impact,
								entries: IMPACT_ENTRIES,
								optionIcon: (value) => impactOptionDot(h, value),
								onInput: (value) => Msg.ChangedIncidentEditField({ field: "impact", value }),
							}),
						TimeFields(h, form, issues?.times ?? null, time.timeZone),
						form.kind === "maintenance" &&
							form.status !== "completed" &&
							EndChoice(h, {
								name: "status-page-incident-edit-auto-complete",
								autoComplete: form.autoComplete,
								onChange: (autoComplete) =>
									Msg.ChangedIncidentEditAutoComplete({ autoComplete }),
							}),
						ComponentChecklist(h, c, {
							checkedIds: form.componentIds,
							idPrefix: "status-page-incident-edit-component",
							onToggle: (componentId) => Msg.ToggledIncidentEditComponent({ componentId }),
						}),
						FailureAlert(h, "Couldn't save the changes", c.model.incidentEditFailure),
					],
	})
}

/** The three incident dialogs; each renders only while open. */
export const IncidentDialogs = (h: H, c: Ctx, page: V2StatusPage, time: TimeInputs) => [
	ComposeDialog(h, c, page, time),
	UpdateDialog(h, c, time),
	EditDialog(h, c, time),
]
