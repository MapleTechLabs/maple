/**
 * The editor's core steps: a search change (tab and section), the page preview's history, what
 * is open (a component in place, an incident or Add in the side sheet) and clicks in the preview.
 */
import type { StatusPagePreviewParams } from "@maple/domain/http/v2"
import { PREVIEW_FIELDS, type PreviewField } from "@maple/status-page"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { emptyComponentForm } from "../model/shared/form"
import { type SettingsSection, statusPageHref, statusPageViewHref, publicPageLink } from "../api"
import { OPEN_PREVIEW_VALUE, OPEN_PUBLIC_VALUE } from "../open-page"
import type { PreviewSelection } from "../preview-model"
import { brandingFieldId, OpenPublicPage, RevealEditorField, WaitEditorPreview } from "./commands-local"
import { leaveComponent, unsavedComponent, withForm } from "./components"
import { type EditorLocation, isMonitors, showsPanel } from "./location"
import type { EditorModel } from "./model"
import { selectIncident } from "./incidents"
import { componentsOf, type Ctx, incidentsOf, locationOf, pageIdOf, pageOf, pageUrlOf } from "./reads"
import { navigate, out, type Out } from "./step"

/** Where each setting a preview click names is edited: its Settings section and the field's element id. */
export const PREVIEW_FIELD_TARGETS = {
	name: { section: "basic", id: "status-page-name" },
	logoUrl: { section: "appearance", id: brandingFieldId("logoUrl") },
	logoDarkUrl: { section: "appearance", id: brandingFieldId("logoDarkUrl") },
	websiteUrl: { section: "appearance", id: "status-page-website" },
	supportUrl: { section: "appearance", id: "status-page-support" },
	privacyUrl: { section: "appearance", id: "status-page-privacy" },
	termsUrl: { section: "appearance", id: "status-page-terms" },
	showPoweredBy: { section: "appearance", id: "status-page-powered-by" },
} as const satisfies Record<PreviewField, { section: SettingsSection; id: string }>

export const PAGE_MENU_ID = "status-page-menu"

const isPreviewField = Schema.is(Schema.Literals(PREVIEW_FIELDS))

// LOCATION

/**
 * What is open stays open only where `location` shows it. A navigation cannot wait on a confirm,
 * so a component's unsaved edits stay in the form, neither saved nor dropped, and Monitors opens on them.
 */
const settlePanel = (c: Ctx, location: EditorLocation): EditorModel =>
	showsPanel(c.model.panel, location)
		? c.model
		: Option.match(unsavedComponent(c), {
				onNone: () => ({ ...c.model, panel: null, componentForm: emptyComponentForm }),
				onSome: (component) => ({
					...c.model,
					panel: isMonitors(location) ? { _tag: "Component", componentId: component.id } : null,
				}),
			})

/**
 * The address's tab or section changed (or the page mounted): what is open settles to it, and a
 * field a preview click asked for is revealed once its section is drawn.
 */
export const readLocation = (c: Ctx, tab: string, section: string): Out => {
	const seen = c.model.seenLocation
	const next = { ...c.model, seenLocation: { tab, section } }
	if (seen === null || (seen.tab === tab && seen.section === section)) return out(next)
	const reveal = c.model.revealFieldId
	const settled = settlePanel({ ...c, model: { ...next, revealFieldId: null } }, locationOf(c))
	return reveal === null ? out(settled) : out(settled, RevealEditorField.make({ id: reveal }))
}

// PREVIEW

/**
 * The page as the preview endpoint takes it, for its history alone: each saved component, and the
 * edited one again on the monitor picked for it. Bars come back even where they are off.
 */
export const previewDraftOf = (c: Ctx): Option.Option<StatusPagePreviewParams> =>
	Option.map(pageOf(c), (page) => ({
		name: page.name,
		slug: page.slug,
		components: Arr.map(
			Arr.flatMap(componentsOf(c), (saved) => {
				const edited = withForm(c, saved)
				return edited.monitor_id === saved.monitor_id ? [saved] : [saved, edited]
			}),
			({ id, name, monitor_id }) => ({ id, name, monitor_id, show_uptime: true }),
		),
	}))

/** New components mean new monitors to show history for: the preview reads it again once edits pause. */
export const schedulePreview = (c: Ctx): Out => {
	const generation = Num.increment(c.model.previewGeneration)
	return out({ ...c.model, previewGeneration: generation }, WaitEditorPreview.make({ generation }))
}

// PANEL

/** A component closes once its unsaved edits are dealt with; the sheet hands focus back on its own. */
export const closePanel = (c: Ctx): Out => {
	if (c.model.panel === null) return out(c.model)
	return c.model.panel._tag === "Component"
		? leaveComponent(c, { _tag: "Close" })
		: out({ ...c.model, panel: null })
}

/** Whether the side sheet is open: an incident or Add is (a tab switch closes what it does not show). */
export const isSheetOpen = (c: Ctx): boolean => {
	const panel = c.model.panel
	return panel !== null && panel._tag !== "Component"
}

/**
 * A click in the live page or a Settings preview opens what it landed on where it is edited; a
 * click under Monitors opens the component in place, and one on the header or footer reveals its field.
 */
export const selectFromPreview = (c: Ctx, kind: PreviewSelection["kind"], id: string): Out => {
	const pageId = pageIdOf(c)
	if (pageId === null) return out(c.model)
	const here = locationOf(c)
	if (kind === "field") {
		if (!isPreviewField(id)) return out(c.model)
		// The header and footer are page settings: open their section, at the field.
		const target = PREVIEW_FIELD_TARGETS[id]
		if (here.tab === "settings" && here.section === target.section)
			return out(c.model, RevealEditorField.make({ id: target.id }))
		return out(
			{ ...c.model, revealFieldId: target.id },
			navigate(statusPageHref(pageId, "settings", target.section)),
		)
	}
	// A group's name is edited on its components: a click on it opens its first one.
	if (kind === "component" || kind === "group")
		return Option.match(
			Arr.findFirst(componentsOf(c), (row) => row.id === id),
			{
				onNone: () => out(c.model),
				onSome: (component) => {
					const opened = leaveComponent(c, {
						_tag: "Open",
						componentId: component.id,
						isRevealed: true,
					})
					return isMonitors(here)
						? opened
						: {
								...opened,
								run: [
									...opened.run,
									navigate(statusPageHref(pageId, "settings", "monitors")),
								],
							}
				},
			},
		)
	return Option.match(
		Arr.findFirst(incidentsOf(c), (row) => row.id === id),
		{
			onNone: () => out(c.model),
			onSome: (incident) => {
				const selected = selectIncident(c, incident.id)
				return {
					...selected,
					run: [
						...selected.run,
						navigate(
							statusPageHref(
								pageId,
								incident.kind === "incident" ? "incidents" : "maintenance",
							),
						),
					],
				}
			},
		},
	)
}

/** The "..." menu: links navigate, the rest are this page's own actions. */
export const pickPageMenuItem = (c: Ctx, value: string): Out => {
	const pageId = pageIdOf(c)
	if (pageId === null) return out(c.model)
	switch (value) {
		case OPEN_PUBLIC_VALUE:
			return Option.match(pageOf(c), {
				onNone: () => out(c.model),
				onSome: (page) => {
					const link = publicPageLink(page, pageUrlOf(c, page))
					return link._tag === "Open"
						? out(c.model, OpenPublicPage.make({ url: link.url }))
						: out(c.model)
				},
			})
		case OPEN_PREVIEW_VALUE:
			return out(c.model, navigate(statusPageViewHref(pageId)))
		case "break-glass":
			return out(
				c.model,
				navigate(
					`${statusPageHref(pageId, "settings", "advanced")}#status-page-settings-break-glass`,
				),
			)
		case "delete":
			return out({ ...c.model, isDeletePageOpen: true })
		default:
			return out(c.model)
	}
}
