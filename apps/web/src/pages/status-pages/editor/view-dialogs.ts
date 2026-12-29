/** The editor's side sheet and its confirm dialogs, each controlled by the Model. */
import type { V2StatusPage } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SidePanelSheet } from "@maple/views/kit/Sheet"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { publicAddressOf } from "../api"
import { isSheetOpen } from "./core"
import { EditorMessage as Msg } from "./messages"
import { componentsOf, type Ctx, failureOf, incidentsOf, orgKeyOf } from "./reads"
import { BrandingImageDialog } from "./view-appearance"
import { RemoveCustomDomainDialog } from "./view-domain"
import { IncidentDialogs } from "./view-incident-dialogs"
import { AddSheetBody, AddSheetSubmit, IncidentSheetBody } from "./view-panel"
import type { H, TimeInputs } from "./view"

const SHEET_ID = "status-page-panel"

/** The sheet's incident is not in the list: still being read, the read failed, or it is gone. */
const MissingIncident = (h: H, c: Ctx) => {
	if (AsyncResult.isInitial(c.queries.incidents))
		return h.div.attr("aria-busy", "true").children(Skeleton(h, { className: "h-48 w-full" }))
	return Option.match(failureOf(c.queries.incidents), {
		onSome: (failure) =>
			ErrorState(h, { failure, title: "Couldn't load the incident", onRetry: Msg.ClickedRetry() }),
		onNone: () =>
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"This incident is no longer on the page.",
			),
	})
}

/** The side sheet: the open incident, or Add monitors; it keeps its last content while it closes. */
export const PanelSheet = (h: H, c: Ctx, time: TimeInputs) => {
	const panel = c.model.sheetPanel
	const open = isSheetOpen(c)
	if (panel?._tag === "Add")
		return SidePanelSheet(h, {
			id: SHEET_ID,
			open,
			onClose: Msg.RequestedCloseSheet(),
			title: "Add monitors",
			body: AddSheetBody(h, c),
			footer: (dialog) => [
				dialog.close(Button(h, { variant: "outline" }, ["Cancel"])),
				AddSheetSubmit(h, c),
			],
		})
	const id = panel?._tag === "Incident" ? panel.incidentId : null
	const listed = Option.getOrUndefined(Arr.findFirst(incidentsOf(c), (row) => row.id === id))
	// A closing sheet (its incident just deleted) keeps what it showed.
	const kept =
		c.model.panel === null && c.model.sheetIncident?.id === id ? c.model.sheetIncident : undefined
	const incident = listed ?? kept
	return SidePanelSheet(h, {
		id: SHEET_ID,
		open,
		onClose: Msg.RequestedCloseSheet(),
		title: incident?.title ?? "Incident",
		body: incident === undefined ? [MissingIncident(h, c)] : IncidentSheetBody(h, c, incident, time),
	})
}

/** What removing it does: a draft has no visitors yet, and only a monitored component has a monitor. */
export const removeComponentCopy = (
	page: V2StatusPage,
	component: Readonly<{ monitor_id: string | null }> | undefined,
): string =>
	Arr.join(
		[
			page.draft
				? "It leaves the draft; visitors never see it."
				: "Visitors stop seeing it within a minute.",
			...(component?.monitor_id === null || component === undefined
				? []
				: ["Its monitor keeps running."]),
		],
		" ",
	)

const DeleteComponentDialog = (h: H, c: Ctx, page: V2StatusPage) => {
	const component = Option.getOrUndefined(
		Arr.findFirst(componentsOf(c), (row) => row.id === c.model.confirmDeleteComponentId),
	)
	return ConfirmDialog(h, {
		id: "status-page-delete-component",
		open: c.model.isDeleteComponentOpen,
		onClose: Msg.RequestedCloseDeleteComponent(),
		title: `Remove ${component?.name ?? "this component"} from the page?`,
		description: removeComponentCopy(page, component),
		confirmLabel: "Remove from page",
		isPending: c.model.isDeletingComponent,
		onConfirm: Msg.ClickedConfirmDeleteComponent(),
	})
}

/** Leaving a component with unsaved edits: discard them and go on, or stay on them. */
const DiscardComponentDialog = (h: H, c: Ctx) => {
	const component = Option.getOrUndefined(
		Arr.findFirst(componentsOf(c), (row) => row.id === c.model.pendingLeave?.componentId),
	)
	return ConfirmDialog(h, {
		id: "status-page-discard-component",
		open: c.model.isDiscardOpen,
		onClose: Msg.RequestedCloseDiscard(),
		title: `Discard changes to ${component?.name ?? "this component"}?`,
		description: "Your edits to it are not saved.",
		confirmLabel: "Discard changes",
		cancelLabel: "Keep editing",
		onConfirm: Msg.ClickedConfirmDiscardComponent(),
	})
}

const DiscardIncidentDialog = (h: H, c: Ctx) =>
	ConfirmDialog(h, {
		id: "status-page-discard-incident",
		open: c.model.discardingIncident !== null,
		onClose: Msg.RequestedCloseDiscardIncident(),
		title: "Discard what you wrote?",
		description: "It has not been posted or saved.",
		confirmLabel: "Discard",
		cancelLabel: "Keep editing",
		onConfirm: Msg.ClickedConfirmDiscardIncident(),
		isNested: true,
	})

const DeleteIncidentDialog = (h: H, c: Ctx, page: V2StatusPage) => {
	const incident = Option.getOrUndefined(
		Arr.findFirst(incidentsOf(c), (row) => row.id === c.model.confirmDeleteIncidentId),
	)
	return ConfirmDialog(h, {
		id: "status-page-delete-incident",
		open: c.model.isDeleteIncidentOpen,
		onClose: Msg.RequestedCloseDeleteIncident(),
		title: `Delete ${incident?.title ?? "this incident"}?`,
		description:
			page.draft || incident?.published === false
				? "It and its updates are removed. This cannot be undone."
				: "It and its updates leave the public page and its history within a minute. This cannot be undone.",
		confirmLabel: incident?.kind === "maintenance" ? "Delete maintenance" : "Delete incident",
		isPending: c.model.isDeletingIncident,
		onConfirm: Msg.ClickedConfirmDeleteIncident(),
	})
}

const BreakGlassDialog = (h: H, c: Ctx) => {
	const isRevoke = c.model.breakGlassAction === "revoke"
	return ConfirmDialog(h, {
		id: "status-page-break-glass",
		open: c.model.isBreakGlassOpen,
		onClose: Msg.RequestedCloseBreakGlass(),
		title: isRevoke ? "Revoke the break-glass token?" : "Replace the break-glass token?",
		description: isRevoke
			? "Updates posted with it are refused from now on. You can issue a new one later."
			: "The current token stops working at once. The new one is shown once.",
		confirmLabel: isRevoke ? "Revoke token" : "Replace token",
		isPending: c.model.isChangingBreakGlass,
		onConfirm: Msg.ClickedConfirmBreakGlass(),
	})
}

const DeletePageDialog = (h: H, c: Ctx, page: V2StatusPage) =>
	ConfirmDialog(h, {
		id: "status-page-delete",
		open: c.model.isDeletePageOpen,
		onClose: Msg.RequestedCloseDeletePage(),
		title: `Delete ${page.name}?`,
		description: `${Option.getOrElse(publicAddressOf(orgKeyOf(c), page.slug), () => page.name)} goes offline and its components and incidents are deleted. This cannot be undone.`,
		confirmLabel: "Delete status page",
		isPending: c.model.isDeletingPage,
		onConfirm: Msg.ClickedConfirmDeletePage(),
	})

/** Every dialog the editor opens, in the order the Foldkit editor drew them. */
export const EditorDialogs = (h: H, c: Ctx, page: V2StatusPage, time: TimeInputs) => [
	DeleteComponentDialog(h, c, page),
	DiscardComponentDialog(h, c),
	...IncidentDialogs(h, c, page, time),
	DiscardIncidentDialog(h, c),
	DeleteIncidentDialog(h, c, page),
	BreakGlassDialog(h, c),
	BrandingImageDialog(h, c),
	DeletePageDialog(h, c, page),
	RemoveCustomDomainDialog(h, c),
]
