import { OrgId } from "@maple/domain"
import { describe, expect, test } from "vitest"
import { isNavItemActive, type NavFlags, navGroups, navPreview, partitionSubItems } from "./nav"
import { canReadSmartAlerts } from "./state"
import { Array as Arr, Option } from "effect"

const OFF: NavFlags = { security: false, alertFlows: false }

const infrastructure = Option.getOrUndefined(
	Arr.findFirst(
		Arr.flatMap(navGroups(OFF), (group) => group.items),
		(item) => item.title === "Infrastructure",
	),
)
const subItems = infrastructure?.subItems ?? []
const previewFor = (surfaces: ReadonlyArray<"aws" | "railway" | "hosts"> | null) => {
	if (infrastructure === undefined) return undefined
	const { shown } = partitionSubItems(subItems, surfaces === null ? null : new Set(surfaces), "/")
	return navPreview(infrastructure, shown)
}

describe("navPreview", () => {
	test("shows only the sources an org reports", () => {
		const preview = previewFor(["aws", "railway"])
		expect(Arr.map(preview?.glyphs ?? [], (sub) => sub.title)).toEqual(["Railway", "AWS"])
		expect(preview?.overflow).toBe(0)
	})

	test("with nothing reporting, shows every source and counts the ones past the cap", () => {
		for (const preview of [previewFor([]), previewFor(null)]) {
			const total = (preview?.glyphs.length ?? 0) + (preview?.overflow ?? 0)
			expect(total).toBe(Arr.filter(subItems, (sub) => sub.href !== "/infra").length)
			expect(preview?.overflow).toBeGreaterThan(0)
		}
	})
})

describe("isNavItemActive", () => {
	const activeTitles = (path: string, flags: NavFlags) =>
		Arr.map(
			Arr.filter(
				Arr.flatMap(navGroups(flags), (group) => group.items),
				(item) => isNavItemActive(path, item),
			),
			(item) => item.title,
		)

	test("pages without a row of their own highlight their parent row", () => {
		expect(activeTitles("/anomalies", OFF)).toEqual(["Alerts"])
		expect(activeTitles("/security/code/findings", OFF)).toEqual(["Review & CI"])
	})

	test("a flagged page with its own row highlights only that row", () => {
		const on = { security: true, alertFlows: true }
		expect(activeTitles("/security", on)).toEqual(["Security"])
		expect(activeTitles("/security/code/runs/run_1", on)).toEqual(["Security"])
		expect(activeTitles("/status-pages/stp_abc", on)).toEqual(["Status pages"])
		expect(activeTitles("/cost", on)).toEqual(["Cloud cost"])
		expect(activeTitles("/alerts/flows/runs/afrun_1", on)).toEqual(["Alerts"])
	})
})

describe("navGroups for an analyst", () => {
	/** Every page the analyst's sidebar links to: rows, then their sub-rows. */
	const hrefs = (flags: NavFlags) =>
		Arr.dedupe(
			Arr.flatMap(navGroups(flags, "analyst"), (group) =>
				Arr.flatMap(group.items, (item) => [
					item.href,
					...Arr.map(item.subItems ?? [], (sub) => sub.href),
				]),
			),
		)

	test("links to what is wrong and how the product is doing, and to no setup or explorer page", () => {
		expect(hrefs(OFF)).toEqual([
			"/",
			"/alerts",
			"/alerts/uptime",
			"/alerts/slos",
			"/errors",
			"/status-pages",
			"/analytics",
			"/users",
			"/replays",
			"/dashboards",
			"/cost",
			"/cost/budgets",
		])
	})

	test("leaves out Security, whatever the role allows", () => {
		// Security is an engineer's page.
		expect(hrefs({ security: true, alertFlows: true })).not.toContain("/security")
	})

	test("marks only Incidents on an uptime page, with its Uptime row", () => {
		const items = Arr.flatMap(navGroups(OFF, "analyst"), (group) => group.items)
		const active = Arr.filter(items, (item) => isNavItemActive("/alerts/uptime", item))
		expect(Arr.map(active, (item) => item.title)).toEqual(["Incidents"])
	})
})

describe("navGroups for a role limited to namespaces", () => {
	const hrefs = (flags: NavFlags) =>
		Arr.dedupe(
			Arr.flatMap(navGroups(flags, "scoped"), (group) =>
				Arr.flatMap(group.items, (item) => [
					item.href,
					...Arr.map(item.subItems ?? [], (sub) => sub.href),
				]),
			),
		)

	test("links to the telemetry pages its reads are kept to its namespaces on, and nothing else", () => {
		expect(hrefs(OFF)).toEqual(["/services", "/traces", "/logs"])
		expect(hrefs({ security: true, alertFlows: true })).toEqual(hrefs(OFF))
	})
})

describe("navGroups", () => {
	const titles = (flags: NavFlags) =>
		Arr.flatMap(navGroups(flags), (group) => Arr.map(group.items, (item) => item.title))

	test("the Security row shows only to a reader who may open the Security hub", () => {
		expect(titles(OFF)).not.toContain("Security")
		expect(titles({ ...OFF, security: true })).toContain("Security")
	})

	test("Alerts lists Flows after Rules only for an org in the alertFlows rollout", () => {
		const alertsSubs = (flags: NavFlags) =>
			Arr.map(
				Option.getOrUndefined(
					Arr.findFirst(
						Arr.flatMap(navGroups(flags), (group) => group.items),
						(item) => item.title === "Alerts",
					),
				)?.subItems ?? [],
				(sub) => sub.title,
			)
		expect(alertsSubs(OFF)).not.toContain("Flows")
		expect(Arr.take(alertsSubs({ ...OFF, alertFlows: true }), 3)).toEqual(["Inbox", "Rules", "Flows"])
	})

	test("Alerts lists Smart Alerts after Rules, and after Flows, only for an org in its pilot", () => {
		const alertsSubs = (flags: NavFlags) =>
			Option.getOrUndefined(
				Arr.findFirst(
					Arr.flatMap(navGroups(flags), (group) => group.items),
					(item) => item.title === "Alerts",
				),
			)?.subItems ?? []
		const titles = (flags: NavFlags) => Arr.map(alertsSubs(flags), (sub) => sub.title)
		expect(titles(OFF)).not.toContain("Smart Alerts")
		expect(titles({ ...OFF, alertFlows: true })).not.toContain("Smart Alerts")
		expect(Arr.take(titles({ ...OFF, smartAlertsShadow: true }), 3)).toEqual([
			"Inbox",
			"Rules",
			"Smart Alerts",
		])
		const both = { ...OFF, alertFlows: true, smartAlertsShadow: true }
		expect(Arr.take(titles(both), 4)).toEqual(["Inbox", "Rules", "Flows", "Smart Alerts"])
		expect(Arr.findFirst(alertsSubs(both), (sub) => sub.title === "Smart Alerts")).toMatchObject(
			Option.some({ href: "/alerts/smart", badge: "Shadow" }),
		)
		// An analyst's Incidents section has no setup pages, the pilot's included.
		expect(
			Arr.flatMap(navGroups(both, "analyst"), (group) =>
				Arr.flatMap(group.items, (item) => Arr.map(item.subItems ?? [], (sub) => sub.href)),
			),
		).not.toContain("/alerts/smart")
	})

	test("the Deployments row shows only to a reader who may read recorded deploys", () => {
		expect(titles(OFF)).not.toContain("Deployments")
		expect(titles({ ...OFF, deployments: true })).toContain("Deployments")
		expect(
			Arr.flatMap(navGroups({ ...OFF, security: true, deployments: true }, "analyst"), (g) =>
				Arr.map(g.items, (i) => i.title),
			),
		).not.toContain("Deployments")
	})

	test("Product analytics sits under Explore for every org", () => {
		const exploreSubs = (flags: NavFlags) =>
			Arr.map(
				Option.getOrUndefined(
					Arr.findFirst(
						Arr.flatMap(navGroups(flags), (group) => group.items),
						(item) => item.title === "Explore",
					),
				)?.subItems ?? [],
				(sub) => sub.title,
			)
		expect(exploreSubs(OFF)).toContain("Product analytics")
		expect(titles(OFF)).not.toContain("Product analytics")
	})

	test("the Cloud cost row shows for every org, marked Beta under Monitor", () => {
		const monitor = Arr.findFirst(navGroups(OFF), (group) => group.id === "monitor")
		const cost = Option.flatMap(monitor, (group) =>
			Arr.findFirst(group.items, (item) => item.title === "Cloud cost"),
		)
		expect(Option.getOrUndefined(cost)).toMatchObject({ href: "/cost", badge: "Beta" })
	})
})

describe("canReadSmartAlerts", () => {
	const viewer = (
		smartAlertsShadow: boolean,
		grants: ReadonlyArray<"telemetry:read" | "billing:manage">,
	) => ({
		maybeOrganization: Option.some({
			id: OrgId.make("org_1"),
			name: "Acme",
			imageUrl: "",
			homeRegion: "us" as const,
			isServedHere: true,
			isRegionOpen: false,
			flags: {
				aiAutoTriage: false,
				alertFlows: false,
				dataSources: false,
				deployments: false,
				llmEvals: false,
				securityAudit: false,
				securityPosture: false,
				smartAlertsShadow,
			},
		}),
		maybeGrants: Option.some(grants),
	})

	test("needs the pilot and a role that reads telemetry", () => {
		expect(canReadSmartAlerts(viewer(true, ["telemetry:read"]))).toBe(true)
		expect(canReadSmartAlerts(viewer(false, ["telemetry:read"]))).toBe(false)
		// The API refuses the page's reads without it, so the nav never offers the page.
		expect(canReadSmartAlerts(viewer(true, ["billing:manage"]))).toBe(false)
		expect(canReadSmartAlerts({ ...viewer(true, []), maybeGrants: Option.none() })).toBe(false)
		expect(canReadSmartAlerts(null)).toBe(false)
	})
})
