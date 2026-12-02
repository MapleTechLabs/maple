// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { HubPage, HubProps } from "./HubPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const hubPageSpec: NativePageSpec<"Alerts" | "AlertsSection", HubProps> = {
	routes: ["Alerts", "AlertsSection"],
	// One instance per org: a section change keeps what the last one read.
	key: () => "alerts",
	propsSchema: HubProps,
	props: (route, envelope) =>
		route._tag === "AlertsSection"
			? { tab: route.section, search: route.search, ...envelope }
			: { tab: "inbox", search: withoutLegacyTab(route.search), ...envelope },
	breadcrumbs: [{ label: "Alerts", href: "/alerts" }, { label: "Inbox" }],
}

/** `/alerts`' legacy `tab` redirects to its section's own path; it is no hub filter. */
const withoutLegacyTab = <S extends { readonly tab?: string | undefined }>({ tab: _legacy, ...search }: S) =>
	search

/** `/alerts` and `/alerts/<section>`. */
export const page = defineNativePage("AlertsHub", HubPage, hubPageSpec)
