// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { runEventsRead, runFindingsRead, runRead, targetsRead } from "../../../queries/security-code"
import { AppRoute, hrefOf } from "../../../../route"
import { codeCrumbs } from "../sources"
import { RunPage, RunProps } from "./RunPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const runPageSpec: NativePageSpec<"SecurityRun", typeof RunProps.Type> = {
	routes: ["SecurityRun"],
	key: (route) => route.runId,
	propsSchema: RunProps,
	props: (route, envelope) => ({ runId: route.runId, ...envelope }),
	// The run reports its own crumbs (its repository and short id) once it has read them.
	breadcrumbs: codeCrumbs({ label: "Runs", href: hrefOf(AppRoute.SecurityCodeRuns({ search: {} })) }),
	// A run link warms the run, its newest events, its findings and the targets.
	preload: (route, envelope) => {
		const args = { orgId: envelope.context.orgId, runId: route.runId }
		return [
			runRead.preload(args),
			runEventsRead.preload(args),
			runFindingsRead.preload(args),
			targetsRead.preload({ orgId: envelope.context.orgId }),
		]
	},
}

/** `/security/code/runs/$runId`: one code audit run, live while it is in progress. */
export const page = defineNativePage("SecurityRun", RunPage, runPageSpec)
