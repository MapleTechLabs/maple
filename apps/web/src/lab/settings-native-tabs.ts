import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../island"
import { settingsPageSpec } from "../pages/settings/page"
import {
	type BillingAnswers,
	type SettingsAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	sessionOf,
	settingsIslandFixturePage,
} from "../pages/settings/page/fixtures"
import type { SettingsTab } from "../pages/settings/page/nav"
import * as feedback from "../pages/settings/agent-feedback/fixture-agent-feedback"
import * as audit from "../pages/settings/audit-log/fixture-audit"
import * as automation from "../pages/settings/automation/fixture-automation"
import * as billing from "../pages/settings/billing/fixture-billing"
import * as dataPlatform from "../pages/settings/data-platform/fixture-data-platform"
import * as ingestion from "../pages/settings/ingestion/fixture-ingestion"
import { retentionPolicy, retentionSources } from "../pages/settings/retention/fixture-retention"
import * as sso from "../pages/settings/sso/fixture-sso"
import type { AuditPage } from "../queries/settings-audit"
import { AppRoute } from "../route"
import type { SettingsSearch } from "../route/search"
import { nativeShellLab } from "./native-shell-lab"

// The Effect UI /settings page inside the real shell on the tabs that had Foldkit labs (audit log,
// billing, automation, retention, SSO & SCIM, ingestion), one lab path per tab (`?item=`).

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = () => Effect.fail(toLoadFailure(new Error("The API is down")))

/** What the reads answer, what the Model enters with, and the URL's search beside the tab. */
type State = readonly [SettingsAnswers, SettingsSeeds, typeof SettingsSearch.Type?]

const as = (grants: ReadonlyArray<Policy.Permission>, answers: SettingsAnswers): SettingsAnswers => ({
	session: Effect.succeed(sessionOf(grants)),
	...answers,
})

const auditPage = (data: AuditPage["data"]): AuditPage => ({
	data,
	nextCursor: null,
	since: null,
	until: data[0]?.occurred_at ?? null,
})
const AUDIT: SettingsAnswers = {
	auditPages: Effect.succeed([auditPage(audit.AUDIT_ENTRIES)]),
	auditMembers: audit.AUDIT_MEMBERS,
}

const SPEND: BillingAnswers = {
	plans: Effect.succeed(billing.billingPlans()),
	usage: Effect.succeed(billing.billingUsage()),
	daily: Effect.succeed(billing.billingDaily()),
	aiUsage: Effect.succeed(billing.billingAiUsage()),
	invoices: Effect.succeed(billing.billingInvoices()),
	profile: Effect.succeed(billing.billingProfile()),
}
const STANDALONE: BillingAnswers = {
	...SPEND,
	account: Effect.succeed(billing.standaloneAccount()),
	orgChoices: Effect.succeed(billing.billingOrgChoices()),
}

const AUTOMATION: SettingsAnswers = {
	escalationPolicy: Effect.succeed(automation.escalationPolicy()),
	escalationDestinations: automation.escalationDestinations(),
	escalationAttempts: Effect.succeed(automation.escalationAttempts()),
	groupingRules: Effect.succeed(automation.groupingRules()),
}

const retention = (options: Parameters<typeof retentionPolicy>[0] = {}): SettingsAnswers => ({
	retention: Effect.succeed(retentionPolicy(options)),
	retentionSources: Effect.succeed(retentionSources()),
})
const RETENTION_DAYS = retentionPolicy().organization.days

const ssoAnswers = (document: ReturnType<typeof sso.ssoDocument>): SettingsAnswers => ({
	sso: Effect.succeed(document),
	ssoMembers: Effect.succeed(sso.SSO_MEMBERS),
})

const INGESTION: SettingsAnswers = {
	ingestOverview: Effect.succeed(ingestion.overviewRows()),
	ingestKeys: Effect.succeed(ingestion.ingestKeys()),
	recommendations: Effect.succeed([ingestion.renameRecommendation()]),
	mappings: Effect.succeed([ingestion.attributeMapping()]),
	ingestRules: Effect.succeed(ingestion.ingestRules()),
	ingestRuleStats: Effect.succeed(ingestion.ingestRuleStats()),
	ingestRuleSuggestions: Effect.succeed(ingestion.ingestRuleSuggestions()),
}

const DATA_PLATFORM: SettingsAnswers = {
	customer: Effect.succeed(dataPlatform.byocCustomer()),
	clickHouseSettings: Effect.succeed(dataPlatform.clickHouseSettings()),
	clickHouseDiff: Effect.succeed(dataPlatform.schemaDiff()),
	clickHouseApplyStatus: Effect.succeed(dataPlatform.applyStatus()),
	clickHouseCollectorConfig: Effect.succeed(dataPlatform.collectorConfig()),
	warehouseTotals: Effect.succeed(dataPlatform.usageTotals()),
}

const NO_FEEDBACK = { reports: [], nextCursor: null }

const STATES = {
	"audit-log": [as(ADMIN, AUDIT), {}],
	"audit-log-expanded": [as(ADMIN, AUDIT), { auditLog: { expanded: [audit.AUDIT_ENTRIES[0]?.id ?? ""] } }],
	"audit-log-empty": [as(ADMIN, { auditPages: Effect.succeed([auditPage([])]) }), {}],
	"audit-log-loading": [as(ADMIN, { auditPages: null }), {}],
	"audit-log-failed": [as(ADMIN, { auditPages: DOWN() }), {}],
	billing: [as(ADMIN, { billing: STANDALONE }), {}],
	"billing-payer": [
		as(ADMIN, {
			billing: {
				...SPEND,
				account: Effect.succeed(billing.payerAccount()),
				accountUsage: Effect.succeed(billing.billingAccountUsage()),
			},
		}),
		{},
	],
	"billing-member": [as(MEMBER, { billing: { account: Effect.succeed(billing.memberAccount()) } }), {}],
	"billing-trial": [
		as(ADMIN, { billing: STANDALONE, customer: Effect.succeed(billing.trialCustomer(SETTINGS_NOW)) }),
		{},
	],
	automation: [as(ADMIN, AUTOMATION), {}],
	"automation-member": [as(MEMBER, AUTOMATION), {}],
	"automation-no-rules": [
		as(ADMIN, { ...AUTOMATION, groupingRules: Effect.succeed(automation.groupingRules(0)) }),
		{},
	],
	"automation-loading": [as(ADMIN, {}), {}],
	retention: [as(ADMIN, retention()), {}],
	"retention-longer": [
		as(ADMIN, retention()),
		{ retention: { edits: { ...RETENTION_DAYS, logs: 90 }, nowMs: SETTINGS_NOW } },
	],
	"retention-member": [as(MEMBER, retention()), {}],
	"retention-own-warehouse": [as(ADMIN, retention({ storage: "own_warehouse" })), {}],
	sso: [as(ADMIN, ssoAnswers(sso.fullSsoDocument())), {}],
	"sso-not-entitled": [
		as(ADMIN, ssoAnswers(sso.ssoDocument({ ssoEntitled: false, scimEntitled: false }))),
		{},
	],
	"sso-empty": [as(ADMIN, ssoAnswers(sso.ssoDocument())), {}],
	"sso-pending": [as(ADMIN, ssoAnswers(sso.ssoDocument({ domains: [sso.PENDING_DOMAIN] }))), {}],
	"sso-oidc": [
		as(
			ADMIN,
			ssoAnswers(sso.ssoDocument({ domains: [sso.VERIFIED_DOMAIN], connection: sso.OIDC_CONNECTION })),
		),
		{},
	],
	"sso-member": [as(MEMBER, ssoAnswers(sso.strippedSsoDocument())), {}],
	"sso-enforce": [as(ADMIN, ssoAnswers(sso.connectedSsoDocument())), { sso: { isEnforceOpen: true } }],
	"sso-token": [as(ADMIN, ssoAnswers(sso.fullSsoDocument())), { sso: { issuedToken: "scim_lab_token" } }],
	ingestion: [as(ADMIN, INGESTION), {}],
	"ingestion-member": [as(MEMBER, INGESTION), {}],
	"ingestion-rules-empty": [as(ADMIN, { ...INGESTION, ingestRules: Effect.succeed([]) }), {}],
	"ingestion-loading": [as(ADMIN, {}), {}],
	"data-platform": [as(ADMIN, DATA_PLATFORM), {}],
	"data-platform-empty": [
		as(ADMIN, {
			...DATA_PLATFORM,
			clickHouseSettings: Effect.succeed(dataPlatform.clickHouseSettings({ configured: false })),
		}),
		{},
	],
	"agent-feedback": [as(ADMIN, { agentFeedback: Effect.succeed(feedback.FEEDBACK_PAGE) }), {}],
	"agent-feedback-expanded": [
		as(ADMIN, { agentFeedback: Effect.succeed({ ...feedback.FEEDBACK_PAGE, nextCursor: "more" }) }),
		{ agentFeedback: { expanded: [feedback.FEEDBACK_REPORTS[0]?.id ?? ""] } },
	],
	"agent-feedback-done": [
		as(ADMIN, { agentFeedback: Effect.succeed(feedback.FEEDBACK_DONE_PAGE) }),
		{ agentFeedback: { expanded: [feedback.FEEDBACK_REPORTS[1]?.id ?? ""] } },
		{ status: "done", organization: "org_northwind" },
	],
	"agent-feedback-empty": [as(ADMIN, { agentFeedback: Effect.succeed(NO_FEEDBACK) }), {}],
	"agent-feedback-filtered": [
		as(ADMIN, { agentFeedback: Effect.succeed(NO_FEEDBACK) }),
		{},
		{ kind: "praise", q: "run_sql" },
	],
	"agent-feedback-loading": [as(ADMIN, {}), {}],
	"agent-feedback-failed": [as(ADMIN, { agentFeedback: DOWN() }), {}],
} as const satisfies Record<string, State>

type Item = keyof typeof STATES

/** Hosted (Clerk) mode whatever the dev build's auth mode: the session decides the tabs, as in prod. */
const clerkSpec = (search: typeof SettingsSearch.Type): typeof settingsPageSpec => ({
	...settingsPageSpec,
	props: (route, envelope) => {
		const props = settingsPageSpec.props(route, envelope)
		return {
			...props,
			search: { ...search, ...props.search },
			context: { ...envelope.context, requiresSession: true },
		}
	},
})

/** The page on one tab's states: `route` is fixed per entry, so each tab gets its own lab path. */
export const settingsTabLab = <const I extends Item>(
	tab: SettingsTab,
	path: string,
	items: readonly [I, ...ReadonlyArray<I>],
) =>
	nativeShellLab("SettingsPage", {
		path,
		items,
		route: AppRoute.Settings({ search: { tab } }),
		orgId: "org_lab_settings",
		page: (item) => {
			const [answers, seeds, search = {}]: State = STATES[item]
			return defineNativePage(
				"SettingsPage",
				settingsIslandFixturePage(answers, seeds),
				clerkSpec(search),
			)
		},
	})
