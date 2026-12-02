// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { SettingsPage, SettingsPageProps } from "./SettingsPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const settingsPageSpec: NativePageSpec<"Settings", SettingsPageProps> = {
	routes: ["Settings"],
	propsSchema: SettingsPageProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	// The page reports the active tab's trail once the session names it.
	breadcrumbs: [{ label: "Settings" }],
}

/** `/settings?tab=`: one instance per org. Registered once every tab is on Effect UI. */
export const page = defineNativePage("SettingsPage", SettingsPage, settingsPageSpec)
