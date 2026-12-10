// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { CloudPage, CloudProps } from "./CloudPage"
import { preloadQuery } from "../../../queries/define"
import { CloudOverview } from "../../../queries/security-cloud"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const cloudPageSpec: NativePageSpec<"SecurityCloud" | "SecurityCloudFinding", typeof CloudProps.Type> =
	{
		routes: ["SecurityCloud", "SecurityCloudFinding"],
		// One instance for the list and its findings, so Back from a finding keeps the list's pages.
		key: () => "security-cloud",
		propsSchema: CloudProps,
		props: (route, envelope) =>
			route._tag === "SecurityCloud"
				? { ...envelope, screen: "list", search: route.search, findingSearch: {} }
				: { ...envelope, screen: "finding", search: {}, findingSearch: route.search },
		breadcrumbs: breadcrumbsOf("cloud"),
		// The rail's Cloud link warms the overview both screens read first.
		preload: (_route, envelope) => [preloadQuery(CloudOverview, { orgId: envelope.context.orgId })],
	}

/** `/security/cloud` and its finding detail, in the Security frame. */
export const page = defineNativePage("SecurityCloud", CloudPage, cloudPageSpec)
