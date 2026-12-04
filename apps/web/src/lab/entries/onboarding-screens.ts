// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Record as Rec } from "effect"
import { unsubscribeFixturePage } from "../../native/pages/onboarding/unsubscribe/fixtures"
import { ORGS } from "../../native/kit/org-switcher-fixtures"
import { currentRegion } from "../../platform/region"
import { ClerkCardPage } from "../../native/pages/onboarding/clerk/ClerkCard"
import { clerkSignInFixturePage, wrongRegionFixturePage } from "../../native/pages/onboarding/clerk/fixtures"
import { createOrgFixturePage } from "../../native/pages/onboarding/create-org/fixtures"
import { selectPlanFixturePage } from "../../native/pages/onboarding/select-plan/fixtures"
import { cliLoginFixturePage } from "../../native/pages/onboarding/cli-login/fixtures"
import { mcpAuthorizeFixturePage } from "../../native/pages/onboarding/mcp-authorize/fixtures"
import { Workspace } from "../../native/pages/onboarding/workspace"
import { labMount, nativeLab } from "../native-lab"

// `/lab/onboarding-screens?item=<screen>`: the onboarding screens the root draws outside the shell,
// on Effect UI over fake requests. Click through to see each answer; `-clerk` items draw the org
// switcher (a switch never lands, a create never answers).

const SELF_HOSTED = Workspace.SelfHosted({ orgId: "org_lab" })
const CLERK = Workspace.Clerk({ memberships: ORGS, activeOrgId: ORGS[0].id, name: ORGS[0].name })

const pages = {
	"unsubscribe-pending": labMount("unsubscribe-pending", unsubscribeFixturePage("pending"), {
		token: "digest.lab",
	}),
	"unsubscribe-accepted": labMount("unsubscribe-accepted", unsubscribeFixturePage("accepted"), {
		token: "digest.lab",
	}),
	"unsubscribe-invalid": labMount("unsubscribe-invalid", unsubscribeFixturePage("invalid"), {
		token: "web-analytics.lab",
	}),
	"unsubscribe-failed": labMount("unsubscribe-failed", unsubscribeFixturePage("failed"), {
		token: "digest.lab",
	}),
	"unsubscribe-missing-token": labMount("unsubscribe-missing-token", unsubscribeFixturePage("pending"), {
		token: null,
	}),
	"mcp-loading": labMount("mcp-loading", mcpAuthorizeFixturePage("loading", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"mcp-ready": labMount("mcp-ready", mcpAuthorizeFixturePage("pending", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"mcp-ready-clerk": labMount("mcp-ready-clerk", mcpAuthorizeFixturePage("pending", true), {
		requestId: "mcpreq_lab",
		workspace: CLERK,
	}),
	"mcp-used": labMount("mcp-used", mcpAuthorizeFixturePage("used", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"mcp-invalid": labMount("mcp-invalid", mcpAuthorizeFixturePage("invalid", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"cli-entry": labMount("cli-entry", cliLoginFixturePage("pending"), { workspace: SELF_HOSTED }),
	"cli-ready": labMount("cli-ready", cliLoginFixturePage("pending"), {
		userCode: "WDJB-MJHT",
		workspace: SELF_HOSTED,
	}),
	"cli-ready-clerk": labMount("cli-ready-clerk", cliLoginFixturePage("pending"), {
		userCode: "WDJB-MJHT",
		workspace: CLERK,
	}),
	"cli-invalid": labMount("cli-invalid", cliLoginFixturePage("invalid"), {
		userCode: "WDJB-MJHT",
		workspace: SELF_HOSTED,
	}),
	"cli-other-region": labMount("cli-other-region", cliLoginFixturePage("pending"), {
		userCode: "WDJB-MJHT",
		region: currentRegion === "us" ? "eu" : "us",
		workspace: SELF_HOSTED,
	}),
	"clerk-sign-in": labMount("clerk-sign-in", clerkSignInFixturePage(false), { target: null, brand: null }),
	"clerk-sign-in-preview": labMount("clerk-sign-in-preview", clerkSignInFixturePage(true), {
		target: "/traces",
		brand: null,
	}),
	// Another product's app signed in here (`redirect_url` on its origin): its name, not Maple's.
	"clerk-sign-in-product": labMount("clerk-sign-in-product", clerkSignInFixturePage(false), {
		target: "https://app.acme.example/",
		brand: { name: "Acme", appUrl: "https://app.acme.example", markUrl: null },
	}),
	"clerk-sign-up": labMount("clerk-sign-up", ClerkCardPage, {
		component: "SignUp",
		target: "/quick-start",
		brand: null,
	}),
	"wrong-region": labMount("wrong-region", wrongRegionFixturePage, {
		region: currentRegion === "us" ? "eu" : "us",
		href: "/traces",
		leaveTarget: null,
		orgName: ORGS[1].name,
		memberships: ORGS,
		activeOrgId: ORGS[1].id,
		regionUrl: "https://app.example.test",
	}),
	"org-required": labMount("org-required", createOrgFixturePage("none", false), {
		email: "david@acme.dev",
		fullName: "David Smith",
		memberships: [],
	}),
	"org-required-regions": labMount("org-required-regions", createOrgFixturePage("none", true), {
		email: "david@acme.dev",
		fullName: "David Smith",
		memberships: [],
		showRegions: true,
	}),
	"org-required-invited": labMount("org-required-invited", createOrgFixturePage("invited", false), {
		email: "you@gmail.com",
		fullName: "Sam Lee",
		memberships: [ORGS[0]],
	}),
	"org-required-invitations-failed": labMount(
		"org-required-invitations-failed",
		createOrgFixturePage("failed", false),
		{ email: null, fullName: null, memberships: [] },
	),
	"select-plan": labMount("select-plan", selectPlanFixturePage("startup", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
	"select-plan-reactivating": labMount("select-plan-reactivating", selectPlanFixturePage("mixed", true), {
		orgId: "org_lab",
		isReactivating: true,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
	"select-plan-loading": labMount("select-plan-loading", selectPlanFixturePage("loading", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
	"select-plan-failed": labMount("select-plan-failed", selectPlanFixturePage("failed", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
	"select-plan-confirming": labMount("select-plan-confirming", selectPlanFixturePage("startup", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: true,
		isPlanActive: false,
	}),
	"mcp-incomplete": labMount("mcp-incomplete", mcpAuthorizeFixturePage("loading", false), {
		workspace: SELF_HOSTED,
	}),
}

type Item = keyof typeof pages
const isItem = (value: string | null): value is Item =>
	value !== null && Arr.some(Rec.keys(pages), (key) => key === value)

export const lab = nativeLab("Onboarding screens", (search) => {
	const item = search.get("item")
	return pages[isItem(item) ? item : "unsubscribe-accepted"]
})
