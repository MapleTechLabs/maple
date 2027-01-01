// Runs in the `app-swap` project (`@/app` is `acme-app.ts`) with Clerk sign-in, where the role checks
// run: the app's redirect never sends a viewer to a page their role sends straight back.
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Option } from "effect"
import { afterAll, describe, expect, test, vi } from "vitest"
import * as session from "../root/session"
import * as model from "../root/model"
import * as route from "../route"
import * as plan from "../pages/onboarding/model/plan-gate"
import * as preload from "../root/preload"
import * as shell from "../root/shell/state"

// This project runs in an isolated fork. Pick Clerk before the first import
// so the session and route graphs only need to load once.
vi.hoisted(() => {
	vi.stubGlobal("window", new EventTarget())
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
})

afterAll(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

const ORG = OrgId.make("org_acme")

describe("a dashboard app's redirect under role checks", () => {
	test("sends a viewer who can read the security pages there, and keeps one who cannot from looping", () => {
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
						migrations: false,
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
			pageChunkLoad: model.PageChunkLoad.Idle(),
			parked: [],
			signInVisit: 0,
			isPaletteOpen: false,
			isShortcutsOpen: false,
			isConnectOpen: false,
			isSupportChannelOpen: false,
			heldUrl: null,
			preload: preload.initPreload(),
		})
		const urlOf = (grants: ReadonlyArray<"security:manage" | "telemetry:read">) =>
			Option.map(session.redirectOf(viewer(grants)), (to) => to.url)

		expect(urlOf(["security:manage", "telemetry:read"])).toEqual(Option.some(findings))
		// The role check sends this viewer from findings back to Home, so Home must not send them on.
		expect(urlOf(["telemetry:read"])).not.toEqual(Option.some(findings))
	})
})
