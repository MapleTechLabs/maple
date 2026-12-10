// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { DetectionsPage, DetectionsProps } from "./DetectionsPage"
import { preloadQuery } from "../../../queries/define"
import { ListDetections } from "../../../queries/security-detections"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const detectionsPageSpec: NativePageSpec<"SecurityDetections", typeof DetectionsProps.Type> = {
	routes: ["SecurityDetections"],
	key: () => "security-detections",
	propsSchema: DetectionsProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: breadcrumbsOf("detections"),
	// The rail's Detections link warms the list; a viewer without the grant answers it with a 403.
	preload: (_route, envelope) => [preloadQuery(ListDetections, { orgId: envelope.context.orgId })],
}

/** `/security/detections`, in the Security frame: the alert rules that count audit events, for org admins. */
export const page = defineNativePage("SecurityDetections", DetectionsPage, detectionsPageSpec)
