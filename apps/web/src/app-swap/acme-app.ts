import { Option } from "effect"
import type { DashboardApp } from "../app-definition"
import { AppRoute, hrefOf } from "../route"

const FINDINGS = hrefOf(AppRoute.SecurityFindings({ search: {} }))

/**
 * A second app on these pages, for the `app-swap` test project, which puts it in place of
 * `@/app` the way another app's build does: one sidebar row, Home sent to findings.
 */
export const APP: DashboardApp = {
	name: "Acme",
	nav: () => [{ id: "acme", items: [{ title: "Findings", href: FINDINGS, icon: "ShieldCheckIcon" }] }],
	redirect: (route) =>
		route._tag === "Home" ? Option.some({ url: FINDINGS, isReplace: true }) : Option.none(),
	enabledFeatures: { securityPosture: true },
}
