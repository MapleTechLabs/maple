/** Where the editor's address points: its tab and Settings section. */
import { Array as Arr } from "effect"
import type { StatusPageSearch } from "../../../../route/search"
import { SETTINGS_SECTIONS, type SettingsSection } from "../api"
import type { Panel } from "./model"

/** The editor's tabs: the live page, incidents, maintenance, settings, and the just-published screen. */
export type EditorTab = "page" | "incidents" | "maintenance" | "settings" | "live"

export type EditorLocation = Readonly<{ tab: EditorTab; section: SettingsSection }>

const isSection = (value: string | undefined): value is SettingsSection =>
	Arr.some(SETTINGS_SECTIONS, (section) => section === value)

/**
 * Where the search points; anything unknown is the live page, so an old or mistyped link lands.
 * The old Appearance and JSON tabs are Settings sections now.
 */
export const resolveView = (search: typeof StatusPageSearch.Type): EditorLocation => {
	const section = isSection(search.section) ? search.section : "basic"
	switch (search.view) {
		case "incidents":
		case "maintenance":
		case "settings":
		case "live":
			return { tab: search.view, section }
		case "appearance":
			return { tab: "settings", section: "appearance" }
		case "json":
			return { tab: "settings", section: "advanced" }
		default:
			return { tab: "page", section }
	}
}

/** The Settings sections whose fields change how the page looks, so the page's preview sits beside them. */
// Not Basic settings: nothing there changes how the page looks, so a preview beside it only misleads.
export const PREVIEWED_SECTIONS: ReadonlyArray<SettingsSection> = ["monitors", "appearance"]

/** Whether the location draws the page in a frame whose components and incidents click. */
export const hasClickablePreview = (location: EditorLocation): boolean =>
	location.tab === "page" || (location.tab === "settings" && PREVIEWED_SECTIONS.includes(location.section))

export const isMonitors = (location: EditorLocation): boolean =>
	location.tab === "settings" && location.section === "monitors"

/** Whether the tab shows what is open: a component under Monitors, an incident under its tab. */
export const showsPanel = (panel: Panel | null, location: EditorLocation): boolean => {
	if (panel === null) return false
	switch (panel._tag) {
		case "Component":
		case "Add":
			return isMonitors(location)
		case "Incident":
			return location.tab === "incidents" || location.tab === "maintenance"
	}
}
