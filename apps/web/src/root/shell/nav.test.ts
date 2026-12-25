import { afterEach, describe, expect, test, vi } from "vitest"
import { orgOf } from "../../kit/org-switcher-fixtures"
import { type NavFlags, navGroups, navPreview, partitionSubItems } from "./nav"
import { canReadSmartAlerts, hasSmartAlerts } from "./state"
import { Array as Arr, Option } from "effect"

afterEach(() => {
	vi.unstubAllEnvs()
})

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

	test("leaves out Security, whatever the role allows", () => {
		// Security is an engineer's page.
		expect(hrefs({ security: true, alertFlows: true })).not.toContain("/security")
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
		expect.soft(titles(OFF)).not.toContain("Security")
		expect.soft(titles({ ...OFF, security: true })).toContain("Security")

		{
			// Alerts lists Flows after Rules only for an org in the alertFlows rollout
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
			expect.soft(alertsSubs(OFF)).not.toContain("Flows")
			expect
				.soft(Arr.take(alertsSubs({ ...OFF, alertFlows: true }), 3))
				.toEqual(["Inbox", "Rules", "Flows"])
		}
		{
			// Maple AI Alerts lives inside Alerts -> Rules (not a separate sidebar row) and stays searchable via Rules.views
			const alertsSubs = (flags: NavFlags) =>
				Option.getOrUndefined(
					Arr.findFirst(
						Arr.flatMap(navGroups(flags), (group) => group.items),
						(item) => item.title === "Alerts",
					),
				)?.subItems ?? []
			const titles = (flags: NavFlags) => Arr.map(alertsSubs(flags), (sub) => sub.title)
			expect.soft(titles(OFF)).not.toContain("Smart Alerts")
			expect.soft(titles({ ...OFF, smartAlerts: true })).not.toContain("Smart Alerts")
			expect.soft(titles({ ...OFF, smartAlerts: true })).not.toContain("Maple AI Alerts")
			const both = { ...OFF, alertFlows: true, smartAlerts: true }
			expect.soft(Arr.take(titles(both), 3)).toEqual(["Inbox", "Rules", "Flows"])
			const rulesWithout = Arr.findFirst(alertsSubs(OFF), (sub) => sub.href === "/alerts/rules")
			const rulesWith = Arr.findFirst(alertsSubs(both), (sub) => sub.href === "/alerts/rules")
			expect.soft(Option.getOrUndefined(rulesWithout)?.views).toBeUndefined()
			expect
				.soft(Option.getOrUndefined(rulesWith)?.views)
				.toMatchObject([
					{ href: "/alerts/smart", title: "Maple AI Alerts", paletteTitle: "Maple AI Alerts" },
				])
			// An analyst's Incidents section has no setup pages, Maple AI Alerts included.
			expect
				.soft(
					Arr.flatMap(navGroups(both, "analyst"), (group) =>
						Arr.flatMap(group.items, (item) => Arr.map(item.subItems ?? [], (sub) => sub.href)),
					),
				)
				.not.toContain("/alerts/smart")
		}
		{
			// Product analytics sits under Explore for every org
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
			expect.soft(exploreSubs(OFF)).toContain("Product analytics")
			expect.soft(titles(OFF)).not.toContain("Product analytics")
		}
		{
			// the Cloud cost row shows for every org, marked Beta under Monitor
			const monitor = Arr.findFirst(navGroups(OFF), (group) => group.id === "monitor")
			const cost = Option.flatMap(monitor, (group) =>
				Arr.findFirst(group.items, (item) => item.title === "Cloud cost"),
			)
			expect.soft(Option.getOrUndefined(cost)).toMatchObject({ href: "/cost", badge: "Beta" })
		}
		{
			// Deployments is a Review & CI row, only with the rollout and the grant
			const reviewSubs = (flags: NavFlags) =>
				Arr.map(
					Arr.findFirst(
						Arr.flatMap(navGroups(flags), (group) => group.items),
						(item) => item.title === "Review & CI",
					).pipe(Option.getOrUndefined)?.subItems ?? [],
					(sub) => sub.href,
				)
			expect.soft(reviewSubs({ ...OFF, deployments: true })).toContain("/code-review/deployments")
			expect.soft(reviewSubs(OFF)).not.toContain("/code-review/deployments")
			expect.soft(reviewSubs(OFF)).toContain("/code-review/ci")
			expect.soft(titles({ ...OFF, deployments: true })).not.toContain("Deployments")
		}
	})
})

describe("canReadSmartAlerts", () => {
	const viewer = (grants: ReadonlyArray<"telemetry:read" | "billing:manage">) => ({
		maybeGrants: Option.some(grants),
	})

	test("needs a role that reads telemetry when Clerk auth is enabled", () => {
		expect(canReadSmartAlerts(viewer(["telemetry:read"]), true)).toBe(true)
		// The API refuses the page's reads without it, so the nav never offers the page.
		expect(canReadSmartAlerts(viewer(["billing:manage"]), true)).toBe(false)
		expect(canReadSmartAlerts({ maybeGrants: Option.none() }, true)).toBe(false)
		expect(canReadSmartAlerts(null, true)).toBe(false)
		// Self-hosted holds every permission.
		expect(canReadSmartAlerts(null, false)).toBe(true)
	})

	test("runs only for an org the AI card gate lets through", () => {
		const reader = viewer(["telemetry:read"])
		expect(hasSmartAlerts(reader, null, true)).toBe(true)
		expect(hasSmartAlerts(reader, "trial", true)).toBe(false)
		expect(hasSmartAlerts(reader, "no_plan", true)).toBe(false)
		expect(hasSmartAlerts(viewer(["billing:manage"]), null, true)).toBe(false)
		expect(hasSmartAlerts(null, null, false)).toBe(true)
	})
})

test("the migration row stands under Overview only while there is something to follow", () => {
	const first = (flags: NavFlags) =>
		Arr.map(navGroups(flags)[0]?.items ?? [], (item) => ({ title: item.title, status: item.status }))
	expect(first(OFF)).toEqual([{ title: "Overview", status: undefined }])
	const status = { label: "Your turn", tone: "live" } as const
	expect(first({ ...OFF, migration: status })).toEqual([
		{ title: "Overview", status: undefined },
		{ title: "Migration", status },
	])
})

test("the migration row needs the org's rollout, whatever there is to follow", async () => {
	vi.resetModules()
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	const { paletteFlaggedHrefs, shellNavGroups } = await import("./state")
	const org = orgOf("org_acme", "Acme")
	const viewer = (migrations: boolean) => ({
		maybeUserId: Option.none(),
		maybeUser: Option.none(),
		maybeOrganization: Option.some({ ...org, flags: { ...org.flags, migrations } }),
		memberships: [],
		customer: undefined,
		customerReadAtMs: 0,
		maybeGrants: Option.none(),
	})
	const titles = (migrations: boolean) =>
		Arr.flatMap(shellNavGroups(viewer(migrations), { label: "Your turn", tone: "live" }), (group) =>
			Arr.map(group.items, (item) => item.title),
		)
	expect(titles(false)).not.toContain("Migration")
	expect(titles(true)).toContain("Migration")
	// The palette lists the page before there is a migration, so one can be started from it.
	expect(paletteFlaggedHrefs(viewer(false))).not.toContain("/migration")
	expect(paletteFlaggedHrefs(viewer(true))).toContain("/migration")
})
