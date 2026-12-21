// The native shell's update (pure), ported from the update-level cases of `shell/shell.scene.test.ts`:
// when the sidebar's reads go out, an in-place org change, the version check, and how the combined
// infra read settles and is remembered.
import { Array as Arr, Option, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import { ShellMessage } from "./message"
import { enterOrg, type ShellStep } from "./reads"
import { DashboardsData, initShell, NamespacesData, type ShellState } from "./state"
import { updateShell } from "./update"

const flags = { isMobile: false, theme: "dark", pinnedNamespaces: {}, dashboardFavorites: [] } as const

const statuses = (connected: Partial<Record<string, boolean>> = {}) => ({
	cloudflare: false,
	railway: false,
	vercel: false,
	planetscale: false,
	gcp: false,
	supabase: false,
	aws: false,
	...connected,
})

const surfacesAnswer = (
	orgId: string,
	surfaces: ReadonlyArray<"hosts">,
	connected: Partial<Record<string, boolean>> = {},
) =>
	ShellMessage.SucceededLoadInfraSurfaces({
		orgId,
		maybeSurfaces: Option.some(surfaces),
		integrations: statuses(connected),
		isComplete: true,
	})

const signedIn = (overrides: Partial<ShellState> = {}): ShellState => ({
	...initShell(flags),
	maybeOrgId: Option.some("org_parity"),
	...overrides,
})

const names = (step: ShellStep) => Arr.map(step.work, ({ name }) => name)

describe("native shell update: sidebar reads", () => {
	test("entering an org below md defers the sidebar's reads; on desktop they go at once", () => {
		const mobile = enterOrg("org_parity")(initShell({ ...flags, isMobile: true }))
		const desktop = enterOrg("org_parity")(initShell(flags))
		expect(names(mobile)).toEqual([])
		expect(mobile.model.hasRequestedSidebarData).toBe(false)
		expect(names(desktop)).toContain("LoadInfraSurfaces")
		expect(names(desktop)).toContain("LoadOnCall")
		expect(desktop.model.hasRequestedSidebarData).toBe(true)
		expect(desktop.model.dashboards._tag).toBe("Loading")
	})
})

test("native shell update: in-place org change", () => {
	{
		// entering another org on mobile drops the previous org's pinned dashboards
		const onA = signedIn({
			maybeOrgId: Option.some("org_a"),
			isMobile: true,
			dashboards: DashboardsData.Success({ data: [] }),
		})
		expect.soft(enterOrg("org_b")(onA).model.dashboards._tag).toBe("Idle")
	}
	{
		// entering another org drops the previous org's namespaces, integrations, inbox, last API trace and late answers
		const trace = {
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			method: "POST",
			path: "/internal/query-engine/execute-batch",
			durationMs: 920,
			status: 200,
		}
		const onA = signedIn({
			maybeOrgId: Option.some("org_a"),
			namespaces: NamespacesData.Success({ data: ["a-only"] }),
			integrations: statuses({ cloudflare: true, railway: true }),
			alertsInboxCount: 3,
			lastApiTrace: trace,
		})
		const onB = enterOrg("org_b")(onA).model
		expect.soft(onB.namespaces._tag).toBe("Idle")
		expect.soft(onB.alertsInboxCount).toBeNull()
		expect.soft(onB.lastApiTrace).toBeNull()
		expect.soft(Arr.every(Rec.values(onB.integrations), (flag) => flag === null)).toBe(true)
		const late = updateShell(
			onB,
			ShellMessage.SucceededLoadNamespaces({ orgId: "org_a", namespaces: ["a-only"] }),
		)
		expect.soft(late.model.namespaces._tag).toBe("Idle")
		expect
			.soft(
				updateShell(onB, ShellMessage.ChangedLastApiTrace({ orgId: "org_a", trace })).model
					.lastApiTrace,
			)
			.toBeNull()
		expect
			.soft(
				updateShell(onB, ShellMessage.ChangedLastApiTrace({ orgId: "org_b", trace })).model
					.lastApiTrace,
			)
			.toEqual(trace)
		expect
			.soft(
				updateShell(onB, surfacesAnswer("org_a", [], { cloudflare: true })).model.integrations
					.cloudflare,
			)
			.toBe(null)
		expect
			.soft(updateShell(onB, surfacesAnswer("org_b", [], { railway: true })).model.integrations.railway)
			.toBe(true)
	}
})

describe("native shell update: infra surfaces", () => {
	const answered = (model: ShellState, cloudflare: boolean) =>
		updateShell(model, surfacesAnswer("org_parity", ["hosts"], { cloudflare }))

	test("the combined read tells the pages once, even when it failed", () => {
		const settledBy = (model: ShellState, message: ShellMessage) => updateShell(model, message).out?._tag
		expect.soft(settledBy(signedIn(), surfacesAnswer("org_parity", []))).toBe("SettledInfraSurfaces")
		expect
			.soft(settledBy(signedIn(), ShellMessage.FailedLoadInfraSurfaces({ orgId: "org_parity" })))
			.toBe("SettledInfraSurfaces")
		const failed = updateShell(
			signedIn(),
			ShellMessage.FailedLoadInfraSurfaces({ orgId: "org_parity" }),
		).model
		expect.soft(failed.integrations).toEqual(statuses())
		expect.soft(settledBy(failed, surfacesAnswer("org_parity", [], { aws: true }))).toBe(undefined)
		expect.soft(settledBy(signedIn(), surfacesAnswer("org_b", [], { aws: true }))).toBe(undefined)

		// a late answer for an org the shell has left remembers nothing
		const onB = answered(signedIn(), true).model
		const late = updateShell(onB, surfacesAnswer("org_a", [], { aws: true }))
		expect.soft(late.model.rememberedSurfaces).toEqual({ org_parity: ["cloudflare", "hosts"] })
		expect.soft(late.work).toEqual([])
	})
})
