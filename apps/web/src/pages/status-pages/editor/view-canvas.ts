/**
 * The Live page tab: the page as visitors get it, full width; a click on a component or incident
 * opens it where it is edited. Also the snapshot every smaller preview of a setting renders from.
 */
import { StatusPageComponentStatus, UptimeMonitorId } from "@maple/domain"
import type { V2StatusPage, V2StatusPageComponent } from "@maple/domain/http/v2"
import type { StatusPageSnapshot } from "@maple/domain/status-page"
import { previewSnapshot } from "@maple/status-page"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { monitorStatusOf } from "../model/shared/derive"
import { orNull, type SettingsForm, settingsFormOf, themeOf } from "../model/shared/form"
import {
	daysOf,
	daysWithHistory,
	isListedIncident,
	previewDocument,
	type PreviewState,
	previewTheme,
	simulatePreview,
	toSnapshotIncident,
} from "../preview-model"
import { PreviewControls, PreviewExampleNote, PreviewFrame } from "../preview-view"
import { EditorMessage as Msg } from "./messages"
import {
	type Ctx,
	incidentsOf,
	listedComponentsOf,
	monitorsOf,
	orgKeyOf,
	pageUrlOf,
	servedDaysOf,
	statusReadsFailed,
	statusReadsReady,
} from "./reads"
import type { H } from "./view"

const decodeMonitorId = Schema.decodeUnknownOption(UptimeMonitorId)
const decodeStatus = Schema.decodeUnknownOption(StatusPageComponentStatus)

/** The component as its open form has it, so previews follow every keystroke. */
const asEdited = (c: Ctx, component: V2StatusPageComponent): V2StatusPageComponent => {
	const form = c.model.componentForm
	if (c.model.panel?._tag !== "Component" || form.editingId !== component.id) return component
	return {
		...component,
		name: Str.trim(form.name) === "" ? component.name : Str.trim(form.name),
		description: orNull(form.description),
		group: orNull(form.group),
		monitor_id: Option.getOrNull(decodeMonitorId(form.monitorId)),
		manual_status: Option.getOrNull(decodeStatus(form.manualStatus)),
		show_uptime: form.showUptime,
	}
}

const nowOf = (c: Ctx, page: V2StatusPage): number => c.model.nowMs ?? toEpochMs(page.updated_at)

/** The name the unsaved `form` gives the page; the saved one while the field is empty. */
export const draftName = (page: V2StatusPage, form: SettingsForm): string => orNull(form.name) ?? page.name

/**
 * The page as the editor would publish it: `form`'s fields, the components in their unsaved order
 * with the open one's edits, in `state`.
 */
export const draftSnapshot = (
	c: Ctx,
	page: V2StatusPage,
	form: SettingsForm,
	state: PreviewState,
): StatusPageSnapshot => {
	const nowMs = nowOf(c, page)
	const monitors = monitorsOf(c)
	const shown = simulatePreview(state, {
		components: Arr.map(listedComponentsOf(c), (saved) => {
			const component = asEdited(c, saved)
			const read = daysOf(c.model.previewHistory, component.monitor_id)
			return {
				id: component.id,
				name: component.name,
				description: component.description,
				group: component.group,
				monitorStatus: monitorStatusOf(monitors, component.monitor_id),
				manualStatus: component.manual_status,
				showUptime: component.show_uptime,
				monitored: component.monitor_id !== null,
				...Option.match(Option.fromUndefinedOr(read), {
					onNone: () => undefined,
					onSome: (days) => ({
						days: daysWithHistory(
							servedDaysOf(c, saved.id),
							days,
							component.monitor_id !== saved.monitor_id,
						),
					}),
				}),
			}
		}),
		incidents: Arr.map(
			Arr.filter(incidentsOf(c), (incident) => isListedIncident(incident, nowMs)),
			toSnapshotIncident,
		),
		nowMs,
	})
	return previewSnapshot({
		pageId: page.id,
		page: {
			name: draftName(page, form),
			slug: form.slug,
			orgKey: Option.getOrElse(orgKeyOf(c), () => ""),
			description: orNull(form.description),
			websiteUrl: orNull(form.websiteUrl),
			logoUrl: orNull(form.logoUrl),
			logoDarkUrl: orNull(form.logoDarkUrl),
			faviconUrl: orNull(form.faviconUrl),
			supportUrl: orNull(form.supportUrl),
			privacyUrl: orNull(form.privacyUrl),
			termsUrl: orNull(form.termsUrl),
			customDomain: null,
			visibility: page.visibility,
			showPoweredBy: form.showPoweredBy,
			theme: previewTheme(themeOf(form.theme), c.model.previewScheme),
		},
		components: shown.components,
		incidents: shown.incidents,
		nowMs,
	})
}

/**
 * The whole page as the unsaved `form` would publish it, filling the page's right panel at its
 * own width. Waits for the statuses like any preview. Components and incidents click.
 */
export const SettingsPagePreview = (h: H, c: Ctx, page: V2StatusPage, form: SettingsForm) =>
	VStack(h, { gap: "2", as: "section", className: "h-full px-4 pb-4" })
		.attr("aria-label", "Page preview")
		.children(
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Your page with these settings. Click anything on it to edit it.",
			),
			!statusReadsReady(c)
				? statusReadsFailed(c)
					? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							"No preview: the page's components didn't load.",
						)
					: Skeleton(h, { className: "min-h-0 w-full flex-1 rounded-lg" })
				: PreviewFrame(h, {
						title: `${draftName(page, form)} with these settings`,
						document: previewDocument({
							snapshot: draftSnapshot(c, page, form, "live"),
							nowMs: nowOf(c, page),
							isSelectable: true,
							publicUrl: Option.getOrNull(pageUrlOf(c, page)),
						}),
						isSelectable: true,
						className: "min-h-0 flex-1",
					}),
		)

/** The saved page as visitors get it, with the monitors' history; components and incidents click. */
export const canvasDocument = (c: Ctx, page: V2StatusPage): string =>
	previewDocument({
		snapshot: draftSnapshot(
			{ ...c, model: { ...c.model, pendingOrder: null } },
			page,
			settingsFormOf(page),
			c.model.previewState,
		),
		nowMs: nowOf(c, page),
		isSelectable: true,
		publicUrl: Option.getOrNull(pageUrlOf(c, page)),
	})

export const LivePage = (h: H, c: Ctx, page: V2StatusPage) =>
	VStack(h, { gap: "2", shrink: true, as: "section", className: "min-h-0 flex-1" })
		.attr("aria-label", "Page preview")
		.children(
			HStack(h, { gap: "3", justify: "between", wrap: true, className: "min-h-7" }).children(
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"Click anything on the page to edit it.",
				),
				PreviewControls(h, {
					state: c.model.previewState,
					width: c.model.previewWidth,
					scheme: page.theme.appearance === "auto" ? c.model.previewScheme : null,
					onState: (state) => Msg.PickedPreviewState({ state }),
					onWidth: (width) => Msg.PickedPreviewWidth({ width }),
					onScheme: (scheme) => Msg.PickedPreviewScheme({ scheme }),
				}),
			),
			// Above the frame: the frame takes the height left, so a note under it is never seen.
			PreviewExampleNote(h, c.model.previewState),
			PreviewFrame(h, {
				title: `${page.name} as visitors see it`,
				document: canvasDocument(c, page),
				isSelectable: true,
				width: c.model.previewWidth,
				className: "min-h-80 flex-1",
			}),
		)
