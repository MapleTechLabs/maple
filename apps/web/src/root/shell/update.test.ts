// The native shell's update (pure), ported from the update-level cases of `shell/shell.scene.test.ts`:
// when the sidebar's reads go out, an in-place org change, the version check, and how the combined
// infra read settles and is remembered.
import { Array as Arr, Option, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import { ShellMessage } from "./message"
import { enterOrg, type ShellStep } from "./reads"
import {
	DashboardsData,
	InfraPresenceData,
	initShell,
	NamespacesData,
	shellProbe,
	type ShellState,
} from "./state"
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

	test("below md a page's `useInfraSurfaces` sends one combined read once, not the dashboards", () => {
		const mobile = enterOrg("org_parity")(initShell({ ...flags, isMobile: true })).model
		const asked = updateShell(mobile, ShellMessage.RequestedInfraSurfaces({ isRefresh: false }))
		expect(names(asked)).toEqual(["LoadInfraSurfaces"])
		expect(asked.model.hasRequestedSidebarData).toBe(false)
		expect(
			names(updateShell(asked.model, ShellMessage.RequestedInfraSurfaces({ isRefresh: false }))),
		).toEqual([])
	})

	test("a refresh retries a failed probe and re-reads an answered one, keeping its answer if that fails", () => {
		const ask = (model: ShellState, isRefresh: boolean) =>
			updateShell(model, ShellMessage.RequestedInfraSurfaces({ isRefresh }))
		const failure = ShellMessage.FailedLoadInfraSurfaces({ orgId: "org_parity" })
		const failed = updateShell(ask(signedIn(), false).model, failure).model
		expect(names(ask(failed, false))).toEqual([])
		const retried = ask(failed, true)
		expect(names(retried)).toEqual(["LoadInfraSurfaces"])
		const answered = updateShell(retried.model, surfacesAnswer("org_parity", ["hosts"])).model
		expect(names(ask(answered, false))).toEqual([])
		const reread = ask(answered, true)
		expect(names(reread)).toEqual(["LoadInfraSurfaces"])
		expect(names(ask(reread.model, true))).toEqual([])
		expect(shellProbe(reread.model)).toEqual(["hosts"])
		expect(shellProbe(updateShell(reread.model, failure).model)).toEqual(["hosts"])
	})
})

describe("native shell update: in-place org change", () => {
	test("entering another org on mobile drops the previous org's pinned dashboards", () => {
		const onA = signedIn({
			maybeOrgId: Option.some("org_a"),
			isMobile: true,
			dashboards: DashboardsData.Success({ data: [] }),
		})
		expect(enterOrg("org_b")(onA).model.dashboards._tag).toBe("Idle")
	})

	test("entering another org drops the previous org's namespaces, integrations, inbox and late answers", () => {
		const onA = signedIn({
			maybeOrgId: Option.some("org_a"),
			namespaces: NamespacesData.Success({ data: ["a-only"] }),
			integrations: statuses({ cloudflare: true, railway: true }),
			alertsInboxCount: 3,
		})
		const onB = enterOrg("org_b")(onA).model
		expect(onB.namespaces._tag).toBe("Idle")
		expect(onB.alertsInboxCount).toBeNull()
		expect(Arr.every(Rec.values(onB.integrations), (flag) => flag === null)).toBe(true)
		const late = updateShell(
			onB,
			ShellMessage.SucceededLoadNamespaces({ orgId: "org_a", namespaces: ["a-only"] }),
		)
		expect(late.model.namespaces._tag).toBe("Idle")
		expect(
			updateShell(onB, surfacesAnswer("org_a", [], { cloudflare: true })).model.integrations.cloudflare,
		).toBe(null)
		expect(
			updateShell(onB, surfacesAnswer("org_b", [], { railway: true })).model.integrations.railway,
		).toBe(true)
	})
})

describe("native shell update: version check", () => {
	test("a check that finds the running build keeps the state, so nothing re-renders", () => {
		const model = signedIn()
		expect(
			updateShell(model, ShellMessage.CheckedDeployedCommit({ maybeCommit: Option.none() })).model,
		).toBe(model)
		expect(
			updateShell(model, ShellMessage.CheckedDeployedCommit({ maybeCommit: Option.some("f00dfeed") }))
				.model.isAppOutdated,
		).toBe(true)
	})
})

describe("native shell update: infra surfaces", () => {
	const answered = (model: ShellState, cloudflare: boolean) =>
		updateShell(model, surfacesAnswer("org_parity", ["hosts"], { cloudflare }))

	test("the combined read tells the pages once, even when it failed", () => {
		const settledBy = (model: ShellState, message: ShellMessage) => updateShell(model, message).out?._tag
		expect(settledBy(signedIn(), surfacesAnswer("org_parity", []))).toBe("SettledInfraSurfaces")
		expect(settledBy(signedIn(), ShellMessage.FailedLoadInfraSurfaces({ orgId: "org_parity" }))).toBe(
			"SettledInfraSurfaces",
		)
		const failed = updateShell(
			signedIn(),
			ShellMessage.FailedLoadInfraSurfaces({ orgId: "org_parity" }),
		).model
		expect(failed.integrations).toEqual(statuses())
		expect(settledBy(failed, surfacesAnswer("org_parity", [], { aws: true }))).toBe(undefined)
		expect(settledBy(signedIn(), surfacesAnswer("org_b", [], { aws: true }))).toBe(undefined)
	})

	test("a probe the server could not answer lays out every surface", () => {
		const probeFailed = updateShell(
			signedIn(),
			ShellMessage.SucceededLoadInfraSurfaces({
				orgId: "org_parity",
				maybeSurfaces: Option.none(),
				integrations: statuses({ cloudflare: true }),
				isComplete: false,
			}),
		).model
		expect(probeFailed.infraPresence._tag).toBe("Failure")
		expect(probeFailed.integrations.cloudflare).toBe(true)
	})

	test("a retry that fails keeps the statuses an earlier read answered", () => {
		const probeFailed = updateShell(
			signedIn(),
			ShellMessage.SucceededLoadInfraSurfaces({
				orgId: "org_parity",
				maybeSurfaces: Option.none(),
				integrations: statuses({ cloudflare: true }),
				isComplete: false,
			}),
		).model
		// Reload reads a failed probe again from scratch, so it is loading, not refreshing.
		const retried = updateShell(
			{ ...probeFailed, infraPresence: InfraPresenceData.Loading() },
			ShellMessage.FailedLoadInfraSurfaces({ orgId: "org_parity" }),
		).model
		expect(retried.integrations.cloudflare).toBe(true)
	})

	test("only an answer in full confirms the surfaces, and a failed read after it takes that back", () => {
		const complete = answered(signedIn(), false).model
		expect(complete.isInfraConfirmed).toBe(true)
		const failure = ShellMessage.FailedLoadInfraSurfaces({ orgId: "org_parity" })
		expect(updateShell(complete, failure).model.isInfraConfirmed).toBe(false)
		// One status lookup failed: its `false` stands in, so nothing is confirmed.
		const partial = ShellMessage.SucceededLoadInfraSurfaces({
			orgId: "org_parity",
			maybeSurfaces: Option.some([]),
			integrations: statuses(),
			isComplete: false,
		})
		expect(updateShell(signedIn(), partial).model.isInfraConfirmed).toBe(false)
	})

	test("a late answer for an org the shell has left remembers nothing", () => {
		const onB = answered(signedIn(), true).model
		const late = updateShell(onB, surfacesAnswer("org_a", [], { aws: true }))
		expect(late.model.rememberedSurfaces).toEqual({ org_parity: ["cloudflare", "hosts"] })
		expect(late.work).toEqual([])
	})

	test("a settled answer is remembered only when it differs from the remembered set", () => {
		const first = answered(signedIn(), true)
		expect(first.model.rememberedSurfaces).toEqual({ org_parity: ["cloudflare", "hosts"] })
		expect(names(first)).toEqual(["SaveInfraSurfaces"])
		const remembered = { org_parity: ["cloudflare", "hosts"] as const }
		expect(answered(signedIn({ rememberedSurfaces: remembered }), true).work).toEqual([])
		expect(
			answered(signedIn({ rememberedSurfaces: remembered }), false).model.rememberedSurfaces,
		).toEqual({
			org_parity: ["hosts"],
		})
	})
})
