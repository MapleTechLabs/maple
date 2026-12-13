import { Array as Arr, Option, String as Str } from "effect"
import { urlToAppRoute } from "../route"
import { fromString } from "../route/url"
import type { LabEntry } from "./define"
import { deploymentsList, fleetDeployment } from "./deployments-fixture"

// The lab has no signed-in workspace. Keep links between fixture records, charts and traces
// inside the lab while exercising the same URL serialization as the real pages.
const fleet = fleetDeployment()
const items = ["failed", "release-only", "changed", "first", "fleet"] as const
const records = [...deploymentsList, fleet]
const follow = (event: MouseEvent) => {
	if (
		event.defaultPrevented ||
		event.button !== 0 ||
		event.metaKey ||
		event.ctrlKey ||
		event.shiftKey ||
		event.altKey ||
		!(event.target instanceof Element)
	)
		return
	const link = event.target.closest("a")
	if (
		!(link instanceof HTMLAnchorElement) ||
		link.origin !== window.location.origin ||
		Str.startsWith("/lab/")(link.pathname)
	)
		return
	const parsed = fromString(link.href)
	if (Option.isNone(parsed)) return
	const route = urlToAppRoute(parsed.value)
	let path: string | undefined
	if (route._tag === "Deployments") {
		const index = Arr.findFirstIndex(records, (d) => d.id === route.search.id)
		path = "/lab/deployments?item=" + (Option.isSome(index) ? items[index.value] : "failed")
	}
	if (route._tag === "Service" && Arr.some(records, (d) => d.services.includes(route.serviceName))) {
		path =
			route.serviceName === "fleet-api"
				? "/lab/service-runtimes?item=overview"
				: "/lab/service-runtimes?item=rollout&service=" + encodeURIComponent(route.serviceName)
	}
	if (route._tag === "Traces" && route.search.services?.[0]) {
		path = `${
			"/lab/traces?item=rollout&service=" + encodeURIComponent(route.search.services[0])
		}${route.search.attributeFilters?.[0] ? "&error=1" : ""}`
	}
	if (path) {
		event.preventDefault()
		event.stopPropagation()
		window.location.assign(path)
	}
}
export const deploymentLinks = (entry: LabEntry): LabEntry => ({
	...entry,
	start(container) {
		container.addEventListener("click", follow, true)
		entry.start(container)
	},
})
