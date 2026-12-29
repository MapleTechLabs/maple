/**
 * `/status-pages/$pageId`: the live page, its incidents, its maintenance and its settings. A
 * component opens in place under Settings > Monitors; an incident, or Add monitors, in a side sheet.
 */
import { Component, Subscription } from "effect/ui"
import { StatusPageComponentId } from "@maple/domain"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { Effect, Option, Queue, Schema, Stream } from "effect"
import { componentDrags } from "../model/shared/component-drag"
import { appRequestsLayer } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { pollTicks } from "../../../data/poll"
import { ListMonitors } from "../../../queries/alerts-core"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	ListStatusPageComponents,
	ListStatusPageIncidents,
	RetrieveStatusPage,
	RetrieveStatusPageConfig,
	RetrieveStatusPageCustomDomain,
} from "../../../queries/status-pages"
import { previewSelections } from "../preview-model"
import {
	FetchEditorPreview,
	RefreshEditorCustomDomain,
	RefreshEditorReads,
	RetryEditorReads,
	TrackEditorMonitorCreated,
} from "./commands-local"
import {
	AddEditorComponents,
	ApplyEditorConfig,
	CheckEditorCustomDomain,
	CreateEditorIncident,
	CreateEditorMonitor,
	DeleteEditorComponent,
	DeleteEditorIncident,
	DeleteEditorPage,
	PostEditorIncidentUpdate,
	PublishEditorIncident,
	PublishEditorPage,
	RemoveEditorCustomDomain,
	RemoveEditorPassword,
	ReorderEditorComponents,
	RevokeEditorToken,
	RotateEditorToken,
	SaveEditorComponent,
	SaveEditorIncident,
	SaveEditorSettings,
	SaveEditorVisibility,
	SetEditorCustomDomain,
	SetEditorPassword,
} from "./commands-writes"
import { isAccessDirty } from "./access"
import { unsavedComponent, unsavedOrder } from "./components"
import { EditorDef, type EditorImpl } from "./def"
import { isCustomDomainDirty, isJsonDirty } from "./domain-json"
import { hasUnsentText } from "./incidents"
import { hasClickablePreview, isMonitors } from "./location"
import { EditorMessage as Msg } from "./messages"
import { type EditorModel, editorInitial } from "./model"
import { canManage, type Ctx, customDomainOf, isSettingsDirty, locationOf } from "./reads"
import { editorInit, editorUpdate } from "./update"
import { breadcrumbsOf, EditorView } from "./view"
import { STATUS_PAGE_BASE_URL } from "../api"

/** An edit under Settings that is not saved yet, and no save is sending. */
const hasUnsavedSettings = (c: Ctx): boolean =>
	isCustomDomainDirty(c) ||
	isJsonDirty(c) ||
	(!c.model.isSavingSettings && (isSettingsDirty(c) || isAccessDirty(c))) ||
	(c.model.componentSave?._tag !== "Saving" && Option.isSome(unsavedComponent(c))) ||
	(!c.model.isSavingOrder && Option.isSome(unsavedOrder(c)))

/** What Escape's owner is read from on the focused element. */
export type Focused = Readonly<{
	getAttribute: (name: string) => string | null
	isInside: (selector: string) => boolean
}>

/**
 * A focused popup owns Escape: an open popup trigger, or a list or menu. A disclosure such as a
 * component's row is expanded but no popup, so Escape still closes it.
 */
export const popupOwnsEscape = (focused: Focused): boolean =>
	(focused.getAttribute("aria-expanded") === "true" && focused.getAttribute("aria-haspopup") !== null) ||
	focused.isInside('[role="listbox"], [role="menu"]')

const focusedOf = (element: Element): Focused => ({
	getAttribute: (name) => element.getAttribute(name),
	isInside: (selector) => element.closest(selector) !== null,
})

/** Escape closes the open component, from its inputs too; an open dialog, menu or listbox keeps its own. */
const escapes: Stream.Stream<Msg> = Stream.callback<Msg>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const onKeyDown = (event: KeyboardEvent) => {
				if (
					event.key !== "Escape" ||
					isDialogOpen() ||
					(event.target instanceof Element && popupOwnsEscape(focusedOf(event.target)))
				)
					return
				Queue.offerUnsafe(queue, Msg.PressedEscape())
			}
			document.addEventListener("keydown", onKeyDown)
			return onKeyDown
		}),
		(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown)),
	),
)

const decodeComponentId = Schema.decodeUnknownOption(StatusPageComponentId)

/** A grip let go over a slot: a group's or a component's drop. */
const drops: Stream.Stream<Msg> = componentDrags.pipe(
	Stream.flatMap(({ kind, key, index }): Stream.Stream<Msg> =>
		kind === "group"
			? Stream.make(Msg.DroppedGroup({ group: key === "" ? null : key, index }))
			: Option.match(decodeComponentId(key), {
					onNone: (): Stream.Stream<Msg> => Stream.empty,
					onSome: (componentId) => Stream.make(Msg.DroppedComponent({ componentId, index })),
				}),
	),
)

export const editorImpl: EditorImpl = {
	init: editorInit,
	update: editorUpdate,
	subscriptions: ($) => {
		const c: Ctx = { model: $.model, props: $.props, queries: $.queries }
		const location = locationOf(c)
		return [
			reportBreadcrumbs(breadcrumbsOf(c)),
			confirmUnsavedEdits(
				hasUnsavedSettings(c) || hasUnsentText(c),
				"This status page has changes you have not saved. Leave without saving them?",
			),
			// The tab and section, at mount and on each search change.
			Subscription.make("editor-location", `${location.tab}|${location.section}`, () =>
				Stream.make(Msg.ReadLocation({ tab: location.tab, section: location.section })),
			),
			// Maple checks a waiting domain every minute, so the page follows it without a reload.
			Subscription.make(
				"editor-custom-domain-poll",
				location.tab === "settings" &&
					Option.exists(
						customDomainOf(c),
						({ status }) => status === "pending_dns" || status === "pending_ssl",
					),
				(isWaiting) =>
					isWaiting
						? pollTicks("1 minute").pipe(Stream.map(() => Msg.TickedCustomDomainPoll()))
						: Stream.empty,
			),
			Subscription.make("editor-escape", $.model.panel !== null, (active) =>
				active ? escapes : Stream.empty,
			),
			// A click in the live page's frame, or in a Settings section's preview, opens what it landed on.
			Subscription.make("editor-preview-selection", hasClickablePreview(location), (active) =>
				active
					? previewSelections.pipe(
							Stream.map((selection) => Msg.ReceivedPreviewSelection(selection)),
						)
					: Stream.empty,
			),
			// A component's grip drags it under Settings > Monitors, never while the order is saving.
			Subscription.make(
				"editor-component-drag",
				isMonitors(location) && canManage(c) && !$.model.isSavingOrder,
				(active) => (active ? drops : Stream.empty),
			),
		]
	},
	view: (h, model) => EditorView(h, { model, props: h.props, queries: h.queries }),
}

export const EditorPageNoDeps = EditorDef.make(editorImpl)

/** The page entered with its Model already moved (a dialog open, a fixed clock), for parity tests and the lab. */
export const seededEditorPage = (seed: Partial<EditorModel>) =>
	EditorDef.make({
		...editorImpl,
		init: ($) => $.set({ ...editorInitial(STATUS_PAGE_BASE_URL), ...seed }),
	})

/** The editor's reads and writes. */
export const editorLayers = [
	RetrieveStatusPage.layer,
	ListStatusPageComponents.layer,
	ListStatusPageIncidents.layer,
	ListMonitors.layer,
	RetrieveStatusPageCustomDomain.layer,
	RetrieveStatusPageConfig.layer,
	ReadSessionGrants.layer,
	FetchEditorPreview.layer,
	RetryEditorReads.layer,
	RefreshEditorCustomDomain.layer,
	RefreshEditorReads.layer,
	TrackEditorMonitorCreated.layer,
	SaveEditorComponent.layer,
	ReorderEditorComponents.layer,
	DeleteEditorComponent.layer,
	CreateEditorMonitor.layer,
	AddEditorComponents.layer,
	CreateEditorIncident.layer,
	PostEditorIncidentUpdate.layer,
	PublishEditorIncident.layer,
	SaveEditorIncident.layer,
	DeleteEditorIncident.layer,
	SaveEditorSettings.layer,
	PublishEditorPage.layer,
	RotateEditorToken.layer,
	RevokeEditorToken.layer,
	SetEditorPassword.layer,
	SaveEditorVisibility.layer,
	RemoveEditorPassword.layer,
	ApplyEditorConfig.layer,
	DeleteEditorPage.layer,
	SetEditorCustomDomain.layer,
	CheckEditorCustomDomain.layer,
	RemoveEditorCustomDomain.layer,
	...appRequestsLayer,
] as const

export const EditorPage = EditorPageNoDeps.pipe(Component.provide([...editorLayers]))
