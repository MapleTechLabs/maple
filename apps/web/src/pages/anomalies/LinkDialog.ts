/** The command dialog that links the anomaly to an error issue: a search over the service's issues. */
import type { AnomalyIncidentDocument, ErrorIssueDocument } from "@maple/domain/http"
import { ErrorIssueId } from "@maple/domain/http"
import type { V2ErrorIssue } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { shortIssueId } from "@maple/ui/lib/ids"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Combobox, type ComboboxViewParts, itemId, listId } from "@maple/views/kit/Combobox"
import {
	CommandEmpty,
	CommandGroup,
	CommandHiddenInput,
	CommandInput,
	CommandListbox,
	CommandOption,
} from "@maple/views/kit/Command"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPortal } from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ScrollArea } from "@maple/views/kit/ScrollArea"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { errorIssueFromV2 } from "../../data/error-issues"
import { RelativeTime } from "../../kit/RelativeTime"
import { WorkflowStateIcon } from "../../kit/WorkflowStateIcon"
import { AnomalyMessage } from "./messages"

type H = Html.H<AnomalyMessage>

export const LINK_DIALOG_ID = "anomaly-link-issue"
export const LINK_COMBOBOX_ID = "anomaly-link-issue-command"

export type LinkDialogInputs = Readonly<{
	open: boolean
	/** Counts the openings: each one is a fresh palette. */
	opening: number
	incident: AnomalyIncidentDocument
	issues: AsyncResult.AsyncResult<ReadonlyArray<V2ErrorIssue>, LoadFailure>
	query: string
	allServices: boolean
	nowMs: number
	timeZone: string
}>

/** The issues matching the query, the one already linked left out. */
export const linkableIssues = (inputs: LinkDialogInputs): ReadonlyArray<ErrorIssueDocument> => {
	const issues = Arr.map(AsyncResult.isSuccess(inputs.issues) ? inputs.issues.value : [], errorIssueFromV2)
	const q = Str.toLowerCase(Str.trim(inputs.query))
	const matches =
		q.length === 0
			? issues
			: Arr.filter(
					issues,
					(issue) =>
						Str.includes(q)(Str.toLowerCase(issue.exceptionType)) ||
						Str.includes(q)(Str.toLowerCase(issue.exceptionMessage)) ||
						Str.includes(q)(Str.toLowerCase(issue.serviceName)) ||
						Str.includes(q)(Str.toLowerCase(shortIssueId(issue.id))),
				)
	return Arr.filter(matches, (issue) => issue.id !== inputs.incident.errorIssueId)
}

const Item = (
	h: H,
	palette: ComboboxViewParts,
	issue: ErrorIssueDocument,
	index: number,
	inputs: LinkDialogInputs,
) =>
	palette
		.option(
			CommandOption(h, {}, [
				HStack(h, { gap: "2", align: "center", shrink: true, grow: true, as: "span" }).children(
					WorkflowStateIcon(h, issue.workflowState),
					Typography(h, { tone: "foreground", truncate: true }).children(
						issue.exceptionType || "Unknown error",
					),
					issue.exceptionMessage !== "" &&
						Typography(h, { tone: "muted", truncate: true }).children(issue.exceptionMessage),
				),
				HStack(h, {
					gap: "2",
					align: "center",
					as: "span",
					className: "ml-auto shrink-0 text-xs text-muted-foreground",
				}).children(
					h.code.class(typographyClass({ mono: true })).children(shortIssueId(issue.id)),
					RelativeTime(h, {
						value: issue.lastSeenAt,
						nowMs: inputs.nowMs,
						timeZone: inputs.timeZone,
						className: "tabular-nums",
					}),
				),
			]),
			String(issue.id),
			index,
			false,
		)
		.key(issue.id)
		.attrs({
			"data-highlighted": palette.highlighted === index ? "" : undefined,
			id: itemId(LINK_COMBOBOX_ID, index),
		})
		.on("click", AnomalyMessage.SelectedLinkIssue({ issueId: issue.id }))

const LOAD_FAILURE = toLoadFailure("The issues couldn't be loaded.")

const ListBody = (h: H, palette: ComboboxViewParts, inputs: LinkDialogInputs) => {
	const { incident } = inputs
	if (AsyncResult.isInitial(inputs.issues))
		return SkeletonList(h, { rows: 4, className: "p-2", label: "Loading issues" })
	if (AsyncResult.isFailure(inputs.issues))
		return ErrorState(h, {
			variant: "row",
			failure: AsyncResult.matchWithError(inputs.issues, {
				onInitial: () => LOAD_FAILURE,
				onError: (failure) => failure,
				onDefect: toLoadFailure,
				onSuccess: () => LOAD_FAILURE,
			}),
			title: "Couldn't load issues",
		})
	const filtered = linkableIssues(inputs)
	if (filtered.length === 0)
		return CommandEmpty(h, {}, [
			inputs.query.length > 0
				? `No issues match "${inputs.query}"`
				: inputs.allServices
					? "No issues found"
					: `No issues for ${incident.serviceName}`,
		])
	return CommandGroup(
		h,
		{
			labelId: `${LINK_COMBOBOX_ID}-group-0`,
			label: inputs.allServices ? "All services" : incident.serviceName,
		},
		Arr.map(filtered, (issue, index) => Item(h, palette, issue, index, inputs)),
	)
}

const Palette = (h: H, palette: ComboboxViewParts, inputs: LinkDialogInputs) => {
	const { incident } = inputs
	return [
		CommandInput(h, palette, {
			hasDismissButton: true,
			placeholder: `Search issues${inputs.allServices ? "" : ` in ${incident.serviceName}`}…`,
		}),
		ScrollArea(h, {
			idPrefix: `${LINK_COMBOBOX_ID}-scroll`,
			scrollFade: true,
			scrollbarGutter: true,
		}).children(
			CommandListbox(h, {}, [ListBody(h, palette, inputs)]).attrs({
				"data-empty": "",
				id: listId(LINK_COMBOBOX_ID),
			}),
		),
		HStack(h, {
			align: "center",
			justify: "between",
			className: "border-t border-border-subtle px-3 py-2",
		}).children(
			Typography(h, { size: "xs", tone: "muted" }).children(
				inputs.allServices
					? "Showing issues across all services"
					: `Scoped to ${incident.serviceName}`,
			),
			TextLinkButton(h, { size: "xs" })
				.on("click", AnomalyMessage.ToggledLinkScope())
				.children(inputs.allServices ? `Only ${incident.serviceName}` : "Search all services"),
		),
		CommandHiddenInput(h, palette),
	]
}

/**
 * The dialog, opened from code, inside the palette's Combobox (keyed per opening, so each opening
 * starts with an empty search); the input filters through the page (`TypedLinkQuery`).
 */
export const LinkIssueDialog = (h: H, inputs: LinkDialogInputs): View.Content<AnomalyMessage> =>
	Combobox(h, {
		key: `${LINK_COMBOBOX_ID}-${inputs.opening}`,
		props: {
			id: LINK_COMBOBOX_ID,
			mode: "autocomplete",
			items: Arr.map(linkableIssues(inputs), (issue) => String(issue.id)),
			selected: [],
			isUnfiltered: true,
			initialOpen: true,
		},
		onEmit: (event) =>
			event._tag === "ChangedInput"
				? AnomalyMessage.TypedLinkQuery({ query: event.value })
				: event._tag === "ChangedValue"
					? AnomalyMessage.SelectedLinkIssue({ issueId: ErrorIssueId.make(event.value) })
					: undefined,
		view: (palette) =>
			Dialog(h, {
				key: LINK_DIALOG_ID,
				props: {
					id: LINK_DIALOG_ID,
					kind: "command-dialog",
					open: inputs.open,
					hasTrigger: false,
					isReturningFocus: false,
				},
				onEmit: (event) =>
					event._tag === "RequestedClose" ? AnomalyMessage.ClosedLinkDialog() : undefined,
				view: (dialog) =>
					DialogPortal(h, dialog, { hasTitle: false, ariaLabel: "Link an issue" })?.children(
						inputs.open ? Palette(h, palette, inputs) : [],
					) ?? h.text(""),
			}),
	})
