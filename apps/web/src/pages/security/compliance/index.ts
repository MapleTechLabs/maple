// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { ComplianceProps, CompliancePage, frameworkOf } from "./CompliancePage"
import { preloadQuery } from "../../../queries/define"
import { ReadComplianceSummary } from "../../../queries/security-compliance"
import { ReadComplianceControls } from "../../../queries/security-compliance"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const compliancePageSpec: NativePageSpec<"SecurityCompliance", typeof ComplianceProps.Type> = {
	routes: ["SecurityCompliance"],
	key: () => "security-compliance",
	propsSchema: ComplianceProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: breadcrumbsOf("compliance"),
	// A framework link warms the summary and that framework's controls.
	preload: (route, envelope) => [
		preloadQuery(ReadComplianceSummary, { orgId: envelope.context.orgId }),
		preloadQuery(ReadComplianceControls, {
			orgId: envelope.context.orgId,
			framework: frameworkOf(route),
		}),
	],
}

/** `/security/compliance`: SOC 2, ISO 27001 and CIS AWS controls read against the findings, in the Security frame. */
export const page = defineNativePage("SecurityCompliance", CompliancePage, compliancePageSpec)
