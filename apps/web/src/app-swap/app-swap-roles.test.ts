// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Runs in the `app-swap` project (`@/app` is `acme-app.ts`) with Clerk sign-in, where the role checks
// run: the app's redirect never sends a viewer to a page their role sends straight back.
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/ui/toast.helpers"
import { Option } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"

vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))

afterEach(() => {
	vi.unstubAllEnvs()
})

const ORG = OrgId.make("org_acme")

/** `session.ts` and its model under Clerk sign-in, read after the auth mode is set. */
const clerkModules = async () => {
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	vi.resetModules()
	const [session, model, route, plan, preload, shell] = await Promise.all([
		import("../native/root/session"),
		import("../native/root/model"),
		import("../route"),
		import("../native/model/onboarding/plan-gate"),
		import("../native/root/preload"),
		import("../native/root/shell/state"),
	])
	return { session, model, route, plan, preload, shell }
}

describe("a dashboard app's redirect under role checks", () => {
	test("sends a viewer who can read the security pages there, and keeps one who cannot from looping", async () => {
		const { session, model, route, plan, preload, shell } = await clerkModules()
		const { AppRoute, hrefOf } = route
		const findings = hrefOf(AppRoute.SecurityFindings({ search: {} }))
		const viewer = (grants: ReadonlyArray<"security:manage" | "telemetry:read">) => ({
			route: AppRoute.Home({ search: {} }),
			session: model.Session.SignedIn({ maybeOrgId: Option.some(ORG) }),
			clerk: model.ClerkPhase.Unused(),
			clerkSnapshot: {
				maybeUserId: Option.none(),
				maybeOrgId: Option.some(ORG),
				maybeUser: Option.none(),
				maybeOrganization: Option.some({
					id: ORG,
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
						profiling: false,
						securityAudit: false,
						securityPosture: true,
					},
				}),
				memberships: [],
				maybeRole: Option.none(),
				maybeGrants: Option.some(grants),
				maybePendingTask: Option.none(),
			},
			customer: plan.initCustomer(),
			knownToRenderApp: { [ORG]: true },
			sessionTimeRange: null,
			timeZone: "UTC",
			shell: shell.initShell({
				isMobile: false,
				theme: "light",
				pinnedNamespaces: {},
				dashboardFavorites: [],
			}),
			toasts: Toast.init("toasts"),
			toastActions: {},
			toastRootActions: {},
			page: null,
			parked: [],
			signInVisit: 0,
			isPaletteOpen: false,
			isShortcutsOpen: false,
			isConnectOpen: false,
			isSupportChannelOpen: false,
			preload: preload.initPreload(),
		})
		const urlOf = (grants: ReadonlyArray<"security:manage" | "telemetry:read">) =>
			Option.map(session.redirectOf(viewer(grants)), (to) => to.url)

		expect(urlOf(["security:manage", "telemetry:read"])).toEqual(Option.some(findings))
		// The role check sends this viewer from findings back to Home, so Home must not send them on.
		expect(urlOf(["telemetry:read"])).not.toEqual(Option.some(findings))
	})
})
