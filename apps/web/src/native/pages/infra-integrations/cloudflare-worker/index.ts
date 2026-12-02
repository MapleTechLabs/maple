// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { PROVIDERS } from "../../../../page/kit/providers"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { WorkerPage, WorkerProps } from "./WorkerPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const workerPageSpec: NativePageSpec<"InfraCloudflareWorker", WorkerProps> = {
	routes: ["InfraCloudflareWorker"],
	key: (route) => route.scriptName,
	propsSchema: WorkerProps,
	props: (route, envelope) => ({ scriptName: route.scriptName, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: PROVIDERS.cloudflare.name, href: `${PROVIDERS.cloudflare.infraHref}?view=workers` },
	],
	hasSource: true,
}

/** `/infra/cloudflare/workers/$scriptName`: one Worker; another script is another instance. */
export const page = defineNativePage("InfraCloudflareWorker", WorkerPage, workerPageSpec)
