// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { exposureRead, runtimesRead } from "../../../queries/security-telemetry"
import { AppRoute, hrefOf } from "../../../../route"
import { TelemetryPage, TelemetryProps } from "./TelemetryPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const telemetryPageSpec: NativePageSpec<
	"SecurityExposure" | "SecurityRuntimes",
	typeof TelemetryProps.Type
> = {
	routes: ["SecurityExposure", "SecurityRuntimes"],
	// One instance for both tabs, so a tab change keeps what either has read.
	key: () => "security-telemetry",
	propsSchema: TelemetryProps,
	props: (route, envelope) => ({
		...envelope,
		tab: route._tag === "SecurityExposure" ? "exposure" : "runtimes",
	}),
	// The trail before the page reports its tab's: the frame only, so neither tab shows the other's name.
	breadcrumbs: [{ label: "Security", href: hrefOf(AppRoute.Security()) }],
	// The rail's link warms the tab it opens.
	preload: (route, envelope) => {
		const args = { orgId: envelope.context.orgId, timeZone: envelope.context.timeZone }
		return [route._tag === "SecurityExposure" ? exposureRead.preload(args) : runtimesRead.preload(args)]
	},
}

/** `/security/exposure` and `/security/runtimes`, in the Security frame. */
export const page = defineNativePage("SecurityTelemetry", TelemetryPage, telemetryPageSpec)
