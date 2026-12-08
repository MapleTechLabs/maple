// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../kit/Layout"
import { SettingsProps } from "./def"
import { SettingsPage } from "./SettingsPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const settingsPageSpec: NativePageSpec<"CodeReviewSettings", SettingsProps> = {
	routes: ["CodeReviewSettings"],
	key: () => "code-review-settings",
	propsSchema: SettingsProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: breadcrumbsOf("settings"),
}

/** `/code-review/settings`. */
export const page = defineNativePage("CodeReviewSettings", SettingsPage, settingsPageSpec)
