// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { findingsRead, targetsRead } from "../../../queries/security-code"
import { breadcrumbsOf, FindingPage, FindingProps } from "./FindingPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const findingPageSpec: NativePageSpec<"SecurityFinding", typeof FindingProps.Type> = {
	routes: ["SecurityFinding"],
	key: (route) => `${route.targetId}/${route.fingerprint}`,
	propsSchema: FindingProps,
	props: (route, envelope) => ({ targetId: route.targetId, fingerprint: route.fingerprint, ...envelope }),
	breadcrumbs: breadcrumbsOf(null),
	// A finding link warms its target's findings and the targets.
	preload: (route, envelope) => [
		findingsRead.preload({ orgId: envelope.context.orgId, targetId: route.targetId }),
		targetsRead.preload({ orgId: envelope.context.orgId }),
	],
}

/** `/security/code/findings/$targetId/$fingerprint`: one code audit finding with its triage. */
export const page = defineNativePage("SecurityFinding", FindingPage, findingPageSpec)
