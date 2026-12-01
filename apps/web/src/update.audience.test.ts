import * as Policy from "@maple/domain/policy"
import { OrgId, UserId } from "@maple/domain"
import { Option, Schema } from "effect"
import { describe, expect, test, vi } from "vitest"

// Clerk mode is read at import; the shell's favorites listener targets `window` at import too.
vi.hoisted(() => {
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	Object.assign(globalThis, { window: new EventTarget() })
})
import { ClerkPhase, type Model, Session } from "./model"
import { initCustomer } from "./page/onboarding/plan-gate"
import * as Preload from "./page/preload"
import * as SignIn from "./page/sign-in"
import type { ClerkSnapshot } from "./platform/clerk"
import { AppRoute } from "./route"
import * as Shell from "./shell"
import * as Toast from "@maple/views/ui/toast"
import { pageContextOf, shellClerkOf } from "./update"
import { toNativeContext } from "./native/context"
import * as TooltipHost from "@maple/views/ui/tooltip-host"

// The page and the shell read the viewer's audience from the same Clerk role, so they never disagree.

const orgId = Schema.decodeSync(OrgId)("org_acme")

const snapshotOf = (role: string | null): ClerkSnapshot => ({
	maybeUserId: Option.some(UserId.make("user_ada")),
	maybeOrgId: Option.some(orgId),
	maybeUser: Option.some({ fullName: "Ada Lovelace", email: "ada@acme.test", imageUrl: "" }),
	maybeOrganization: Option.none(),
	memberships: [],
	maybeRole: Option.fromNullishOr(role),
	maybeGrants: Option.map(Option.fromNullishOr(role), (known) => Policy.grantsOf([known])),
	maybePendingTask: Option.none(),
})

const signedIn = (role: string | null): Model => ({
	route: AppRoute.Home({ search: {} }),
	session: Session.SignedIn({ maybeOrgId: Option.some(orgId) }),
	clerk: ClerkPhase.Unused(),
	signIn: SignIn.init(),
	shell: Shell.init({ isMobile: false, theme: "light", pinnedNamespaces: {}, dashboardFavorites: [] }),
	toasts: Toast.init("toasts"),
	toastActions: {},
	toastRootActions: {},
	tooltip: TooltipHost.init("tooltip"),
	page: null,
	pageInstances: 0,
	parkedPages: [],
	onboarding: null,
	clerkSnapshot: snapshotOf(role),
	customer: initCustomer(),
	knownToRenderApp: {},
	preload: Preload.init(),
	sessionTimeRange: null,
	timeZone: "UTC",
})

const audienceOf = (model: Model) => Option.getOrThrow(pageContextOf(model)).audience

/** Signed in on a custom role: Clerk's `org:custom`, with the grants its membership carries. */
const signedInWith = (grants: Policy.Grants): Model => {
	const model = signedIn(Policy.CUSTOM_ROLE_CLERK_KEY)
	return {
		...model,
		clerkSnapshot: { ...snapshotOf(Policy.CUSTOM_ROLE_CLERK_KEY), maybeGrants: Option.some(grants) },
	}
}

describe("page context audience", () => {
	test("a role limited to namespaces is told so, though it holds only read permissions like an analyst", () => {
		const model = signedInWith([Policy.SCOPED_READ, "devices:connect"])
		expect(audienceOf(model)).toBe("scoped")
		expect(Shell.shellAudience(shellClerkOf(model))).toBe("scoped")
	})

	test("an analyst's pages are told so, as their shell is", () => {
		const model = signedIn("org:analyst")
		expect(audienceOf(model)).toBe("analyst")
		expect(Shell.shellAudience(shellClerkOf(model))).toBe("analyst")
	})

	test("any other role, and a role Clerk has not read yet, is an operator", () => {
		expect(audienceOf(signedIn("org:admin"))).toBe("operator")
		expect(audienceOf(signedIn("org:member"))).toBe("operator")
		expect(audienceOf(signedIn(null))).toBe("operator")
	})
})

describe("the Overview the root draws", () => {
	// The native Overview draws the analyst's page when its props say so (`OverviewPage`).
	const islandAudienceOf = (role: string) =>
		toNativeContext(Option.getOrThrow(pageContextOf(signedIn(role)))).audience

	test("an analyst's Overview is told it is an analyst's, an admin's keeps the engineers'", () => {
		expect(islandAudienceOf("org:analyst")).toBe("analyst")
		expect(islandAudienceOf("org:admin")).toBe("operator")
	})
})
