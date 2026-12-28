import { expect, it } from "vitest"
import { kubernetesBreadcrumbs, shownTimeSearch } from "./view-tabs"

it("a page on its default range hands that range on, and a picked one as it is", () => {
	expect(shownTimeSearch({}, "24h")).toEqual({ timePreset: "24h" })
	expect(shownTimeSearch({ timePreset: "6h" }, "24h")).toEqual({ timePreset: "6h" })
	const custom = { startTime: "2026-10-23 08:00:00", endTime: "2026-10-23 10:00:00" }
	expect(shownTimeSearch(custom, "24h")).toEqual(custom)
})

it("a workload's breadcrumb goes back to the list of its own kind, over the same window", () => {
	const crumbs = kubernetesBreadcrumbs("workloads", { timePreset: "7d" }, [{ label: "agent" }], "daemonset")
	expect(crumbs).toEqual([
		{ label: "Infrastructure", href: "/infra?timePreset=7d" },
		{ label: "Kubernetes", href: "/infra/kubernetes?timePreset=7d" },
		{ label: "Workloads", href: "/infra/kubernetes/workloads?kind=daemonset&timePreset=7d" },
		{ label: "agent" },
	])
})
