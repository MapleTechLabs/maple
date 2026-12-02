import { Array as Arr, Effect, Record as Rec, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { nativeLabPage } from "../../native/lab"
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
import { defineLabWithFlags } from "../define"

// `/lab/onboarding-screens?item=<screen>`: the onboarding screens the root draws outside the shell,
// on Effect UI over fake requests. Click through to see each answer; `-clerk` items draw the org
// switcher (a switch never lands, a create never answers).

const SELF_HOSTED = Workspace.SelfHosted({ orgId: "org_lab" })
const CLERK = Workspace.Clerk({ memberships: ORGS, activeOrgId: ORGS[0].id, name: ORGS[0].name })

const pages = {
	"unsubscribe-pending": nativeLabPage("unsubscribe-pending", unsubscribeFixturePage("pending"), {
		token: "digest.lab",
	}),
	"unsubscribe-accepted": nativeLabPage("unsubscribe-accepted", unsubscribeFixturePage("accepted"), {
		token: "digest.lab",
	}),
	"unsubscribe-invalid": nativeLabPage("unsubscribe-invalid", unsubscribeFixturePage("invalid"), {
		token: "web-analytics.lab",
	}),
	"unsubscribe-failed": nativeLabPage("unsubscribe-failed", unsubscribeFixturePage("failed"), {
		token: "digest.lab",
	}),
	"unsubscribe-missing-token": nativeLabPage(
		"unsubscribe-missing-token",
		unsubscribeFixturePage("pending"),
		{
			token: null,
		},
	),
	"mcp-loading": nativeLabPage("mcp-loading", mcpAuthorizeFixturePage("loading", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"mcp-ready": nativeLabPage("mcp-ready", mcpAuthorizeFixturePage("pending", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"mcp-ready-clerk": nativeLabPage("mcp-ready-clerk", mcpAuthorizeFixturePage("pending", true), {
		requestId: "mcpreq_lab",
		workspace: CLERK,
	}),
	"mcp-used": nativeLabPage("mcp-used", mcpAuthorizeFixturePage("used", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"mcp-invalid": nativeLabPage("mcp-invalid", mcpAuthorizeFixturePage("invalid", false), {
		requestId: "mcpreq_lab",
		workspace: SELF_HOSTED,
	}),
	"cli-entry": nativeLabPage("cli-entry", cliLoginFixturePage("pending"), { workspace: SELF_HOSTED }),
	"cli-ready": nativeLabPage("cli-ready", cliLoginFixturePage("pending"), {
		userCode: "WDJB-MJHT",
		workspace: SELF_HOSTED,
	}),
	"cli-ready-clerk": nativeLabPage("cli-ready-clerk", cliLoginFixturePage("pending"), {
		userCode: "WDJB-MJHT",
		workspace: CLERK,
	}),
	"cli-invalid": nativeLabPage("cli-invalid", cliLoginFixturePage("invalid"), {
		userCode: "WDJB-MJHT",
		workspace: SELF_HOSTED,
	}),
	"cli-other-region": nativeLabPage("cli-other-region", cliLoginFixturePage("pending"), {
		userCode: "WDJB-MJHT",
		region: currentRegion === "us" ? "eu" : "us",
		workspace: SELF_HOSTED,
	}),
	"clerk-sign-in": nativeLabPage("clerk-sign-in", clerkSignInFixturePage(false), { target: null }),
	"clerk-sign-in-preview": nativeLabPage("clerk-sign-in-preview", clerkSignInFixturePage(true), {
		target: "/traces",
	}),
	"clerk-sign-up": nativeLabPage("clerk-sign-up", ClerkCardPage, {
		component: "SignUp",
		target: "/quick-start",
	}),
	"wrong-region": nativeLabPage("wrong-region", wrongRegionFixturePage, {
		region: currentRegion === "us" ? "eu" : "us",
		href: "/traces",
		leaveTarget: null,
		orgName: ORGS[1].name,
		memberships: ORGS,
		activeOrgId: ORGS[1].id,
		regionUrl: "https://app.example.test",
	}),
	"org-required": nativeLabPage("org-required", createOrgFixturePage("none", false), {
		email: "david@acme.dev",
		fullName: "David Smith",
		memberships: [],
	}),
	"org-required-regions": nativeLabPage("org-required-regions", createOrgFixturePage("none", true), {
		email: "david@acme.dev",
		fullName: "David Smith",
		memberships: [],
		showRegions: true,
	}),
	"org-required-invited": nativeLabPage("org-required-invited", createOrgFixturePage("invited", false), {
		email: "you@gmail.com",
		fullName: "Sam Lee",
		memberships: [ORGS[0]],
	}),
	"org-required-invitations-failed": nativeLabPage(
		"org-required-invitations-failed",
		createOrgFixturePage("failed", false),
		{ email: null, fullName: null, memberships: [] },
	),
	"select-plan": nativeLabPage("select-plan", selectPlanFixturePage("startup", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
	"select-plan-reactivating": nativeLabPage(
		"select-plan-reactivating",
		selectPlanFixturePage("mixed", true),
		{ orgId: "org_lab", isReactivating: true, isCheckoutReturn: false, isPlanActive: false },
	),
	"select-plan-loading": nativeLabPage("select-plan-loading", selectPlanFixturePage("loading", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
	"select-plan-failed": nativeLabPage("select-plan-failed", selectPlanFixturePage("failed", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
	"select-plan-confirming": nativeLabPage(
		"select-plan-confirming",
		selectPlanFixturePage("startup", false),
		{ orgId: "org_lab", isReactivating: false, isCheckoutReturn: true, isPlanActive: false },
	),
	"mcp-incomplete": nativeLabPage("mcp-incomplete", mcpAuthorizeFixturePage("loading", false), {
		workspace: SELF_HOSTED,
	}),
}

type Item = keyof typeof pages
const isItem = (value: string | null): value is Item =>
	value !== null && Arr.some(Rec.keys(pages), (key) => key === value)

const Model = Schema.Struct({ item: Schema.String })
type Model = typeof Model.Type

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const flags = Effect.sync(() => {
	const item = new URLSearchParams(window.location.search).get("item")
	return { item: isItem(item) ? item : "unsubscribe-accepted" }
})

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	pages[isItem(model.item) ? model.item : "unsubscribe-accepted"](h)

export const lab = defineLabWithFlags("Onboarding screens", {
	Model,
	Flags: Model,
	flags,
	init: (input: Model) => ({ model: input }),
	update: (model: Model, _message: Message) => ({ model }),
	view,
})
