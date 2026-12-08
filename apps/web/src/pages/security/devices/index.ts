// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { DevicesPage, DevicesProps } from "./DevicesPage"
import { preloadQuery } from "../../../queries/define"
import { ListDevices } from "../../../queries/security-devices"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const devicesPageSpec: NativePageSpec<"SecurityDevices", typeof DevicesProps.Type> = {
	routes: ["SecurityDevices"],
	key: () => "security-devices",
	propsSchema: DevicesProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: breadcrumbsOf("devices"),
	// The rail's Devices link warms the findings read.
	preload: (_route, envelope) => [preloadQuery(ListDevices, { orgId: envelope.context.orgId })],
}

/** `/security/devices`, in the Security frame: failing policies and vulnerable software from the device sources. */
export const page = defineNativePage("SecurityDevices", DevicesPage, devicesPageSpec)
