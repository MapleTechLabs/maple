/** `/settings?tab=`: the nav rail and the active tab, each tab a child bound once opened. */
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Clock, Effect, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { CreatableApiKeyKind } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { SettingsSearch, SettingsTab } from "../../../route/search"
import { AppRoute, hrefOf } from "../../../route"
import { type SettingsTab as SettingsTabId, settingsTabLabels, visibleSections } from "./nav"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { NavShell } from "../../../kit/NavShell"
import type { PageRails } from "../../../outbox"
import { ReadSettingsCustomer, ReadSettingsSession } from "../../../queries/settings-session"
import { GeneralTab, generalTabLayers } from "../general/GeneralTab"
import { KeysHeaderActions } from "../keys/header"
import { GatedButton } from "../../../kit/GatedControl"
import { RolesTab, rolesTabLayers } from "../roles/RolesTab"
import { DomainsTab, domainsTabLayers } from "../domains/DomainsTab"
import { AddDomainButton } from "../domains/view"
import { ReadClerkOrganization } from "../../../queries/settings-general"
import { MembersTab, membersTabLayers } from "../members/MembersTab"
import { KeysTab, keysTabLayers } from "../keys/KeysTab"
import { canCreateApiKey } from "../keys/model"
import { McpTab, mcpTabLayers } from "../mcp/McpTab"
import { BillingTab, billingTabLayers } from "../billing/BillingTab"
import {
	AgentFeedbackTab,
	agentFeedbackTabLayers,
	RefreshAgentFeedback,
} from "../agent-feedback/AgentFeedbackTab"
import { filtersOf as feedbackFiltersOf, isWaitingOf as isFeedbackWaiting } from "../agent-feedback/model"
import { AuditLogTab, auditLogTabLayers } from "../audit-log/AuditLogTab"
import { AiTab, aiTabLayers } from "../ai/AiTab"
import { RetentionTab, retentionTabLayers } from "../retention/RetentionTab"
import { SetupHealthTab, setupHealthTabLayers } from "../setup-health/SetupHealthTab"
import { AutomationTab, automationTabLayers } from "../automation/AutomationTab"
import { DataSourcesTab, dataSourcesTabLayers, screenOf } from "../data-sources/DataSourcesTab"
import { Screen as DataSourcesScreen } from "../data-sources/model"
import { connectButton as DataSourcesConnect } from "../data-sources/view-list"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { ListAgentFeedback } from "../../../queries/settings-agent-feedback"
import { ListDataSources } from "../../../queries/settings-data-sources"
import { IngestionTab, ingestionTabLayers } from "../ingestion/IngestionTab"
import { DataPlatformTab, dataPlatformTabLayers } from "../data-platform/DataPlatformTab"
import { SsoTab, ssoTabLayers } from "../sso/SsoTab"
import { withoutCheckoutReturn } from "../../../kit/billing/checkout-return"
import {
	activeTabOf,
	deniedRequestOf,
	grantsOf,
	isKnownMember,
	isEmpty,
	isRoleUnknown,
	isSettingsLoading,
	pageNoteOf,
	type SettingsReads,
	visibilityOf,
} from "./state"
import { tabDescription, type SettingsTabs } from "./tabs"
import { LoadingBody, LoadingTitle, LockedDataPlatform, NoSettings, PageNoteAlert } from "./view"

export const SettingsPageProps = nativePageProps({ search: SettingsSearch })
export type SettingsPageProps = typeof SettingsPageProps.Type

export const SettingsPageModel = Schema.Struct({
	/** The clock at entry, for relative times. */
	nowMs: Schema.Number,
	/** A `?tab=` deep link the viewer could not open; its note outlives the URL rewrite. */
	deniedTab: Schema.NullOr(SettingsTab),
	/** The Keys tab's create dialog, opened from the header's button: its kind while open. */
	keysCreate: Schema.NullOr(CreatableApiKeyKind),
	/** The Members tab's invite dialog, opened from the header's button. */
	isMembersInviteOpen: Schema.Boolean,
	/** The Roles tab's create dialog, opened (empty) from the header's button. */
	isRolesCreateOpen: Schema.Boolean,
	/** The Domains tab's add dialog, opened from the header's button. */
	isDomainsAddOpen: Schema.Boolean,
	/** The Data sources tab's view; `null` until it moves, so a link's source or kind opens first. */
	dataSourcesScreen: Schema.NullOr(DataSourcesScreen),
	/** The tabs opened this visit: each stays bound, so coming back shows it as it was left. */
	openedTabs: Schema.Array(SettingsTab),
})
export type SettingsPageModel = typeof SettingsPageModel.Type

/** The page as it enters: no denied tab, no header dialog open. */
export const SETTINGS_PAGE_ENTRY: SettingsPageModel = {
	nowMs: 0,
	deniedTab: null,
	keysCreate: null,
	isMembersInviteOpen: false,
	isRolesCreateOpen: false,
	isDomainsAddOpen: false,
	dataSourcesScreen: null,
	openedTabs: [],
}

export const SettingsPageMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ClickedTab: { tab: SettingsTab },
	/** A tab showed for the first time (a click, a link, Back or Forward). */
	OpenedTab: { tab: SettingsTab },
	/** The URL names a tab the viewer cannot open, now that the nav can tell. */
	DeniedTab: { tab: SettingsTab },
	ClosedRailSheet: {},
	ClickedCreateKey: {},
	PickedCreateKeyKind: { kind: CreatableApiKeyKind },
	ClosedKeysCreate: {},
	ClickedInviteMember: {},
	ClosedMembersInvite: {},
	ClickedCreateRole: {},
	ClosedRolesCreate: {},
	ClickedAddDomain: {},
	ClosedDomainsAdd: {},
	/** The Data sources tab moved to another view, or the header's Connect opened the kind picker. */
	ChangedDataSourcesScreen: { screen: DataSourcesScreen },
	/** The Agent feedback header's Reload. */
	ClickedReloadFeedback: {},
	/** The Billing tab's checkout return settled: drop `checkout=complete` from the URL. */
	SettledCheckout: { isConfirmed: Schema.Boolean },
})
export type SettingsPageMessage = typeof SettingsPageMessage.Type

export const ReadSettingsClock = Command.make("settings/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => SettingsPageMessage.ReadClock({ nowMs })),
)

/** The settings rail as a filter rail, named like the Foldkit page's. */
const SETTINGS_RAIL: PageRails = { filters: { label: "Settings" }, right: false }

/** The audit filters ride along on a tab switch. */
const auditLogSearchOf = (search: SettingsPageProps["search"]) => ({
	range: search.range,
	since: search.since,
	until: search.until,
	actor: search.actor,
	actor_type: search.actor_type,
	outcome: search.outcome,
})

const readsOf = ($: {
	readonly props: SettingsPageProps
	readonly queries: Pick<SettingsReads, "session" | "customer">
}): SettingsReads => ({
	requiresSession: $.props.context.requiresSession,
	requestedTab: $.props.search.tab,
	session: $.queries.session,
	customer: $.queries.customer,
})

/** The tab whose content shows: none while loading, empty, or on a locked Data platform. */
const shownTabOf = (reads: SettingsReads): SettingsTabId | null => {
	if (isSettingsLoading(reads) || isEmpty(reads)) return null
	const active = activeTabOf(reads)
	return active === "data-platform" && visibilityOf(reads).isDataPlatformLocked === true ? null : active
}

/** The Data sources tab's view: connecting is admin-only, so a shared connect link opens the list for members. */
const dataSourcesScreenOf = (
	model: SettingsPageModel,
	props: SettingsPageProps,
	grants: ReturnType<typeof grantsOf>,
) =>
	model.dataSourcesScreen ??
	screenOf(
		Policy.can(grants, "data_sources:manage")
			? { source: props.search.source, connect: props.search.connect }
			: { source: props.search.source },
	)

/**
 * The page around given tab components (seeded ones in tests and labs), its clock at `entryNowMs`
 * until read, its Model entered with `seed`.
 */
export const makeSettingsPage = (tabs: SettingsTabs, entryNowMs = 0, seed: Partial<SettingsPageModel> = {}) =>
	Html.component({
		name: "SettingsPage",
		props: SettingsPageProps,
		model: SettingsPageModel,
		message: SettingsPageMessage,
		queries: {
			// Self-hosted mode has no session and holds every permission.
			session: {
				query: ReadSettingsSession,
				args: ({ props }) =>
					props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
			},
			customer: { query: ReadSettingsCustomer, args: ({ props }) => ({ orgId: props.context.orgId }) },
			// The Data sources header offers Connect once the list has a source.
			dataSources: {
				query: ListDataSources,
				args: ({ props }) =>
					props.search.tab === "data-sources" ? { orgId: props.context.orgId } : undefined,
			},
			// The Agent feedback header's Reload spins with the list: the tab's own read, once it is open.
			agentFeedback: {
				query: ListAgentFeedback,
				args: ({ props, model }) =>
					props.search.tab === "agent-feedback" && model.openedTabs.includes("agent-feedback")
						? { orgId: props.context.orgId, filters: feedbackFiltersOf(props.search) }
						: undefined,
			},
			// The Domains header offers Add domain only once the organization is known.
			org: {
				query: ReadClerkOrganization,
				args: ({ props }) =>
					props.search.tab === "domains" ? { orgId: props.context.orgId } : undefined,
			},
		},
		// Each tab is bound once opened, so coming back shows it as it was left (a draft, an open
		// dialog) while its reads refresh, as the Foldkit page's kept tabs did.
		children: ({ model, props, queries }) => {
			const reads = readsOf({ props, queries })
			const shown = shownTabOf(reads)
			const isBound = (tab: SettingsTabId) => tab === shown || model.openedTabs.includes(tab)
			const orgId = props.context.orgId
			const grants = grantsOf(reads)
			const timeZone = props.context.timeZone
			const visibility = visibilityOf(reads)
			const userId = AsyncResult.isSuccess(reads.session) ? reads.session.value.userId : null
			return {
				general:
					isBound("general") &&
					Component.child(tabs.general, {
						key: "general",
						props: { orgId, grants, isKnownMember: isKnownMember(reads) },
					}),
				members:
					isBound("members") &&
					Component.child(tabs.members, {
						key: "members",
						props: {
							orgId,
							grants,
							isKnownMember: isKnownMember(reads),
							nowMs: model.nowMs,
							timeZone,
							isInviteOpen: model.isMembersInviteOpen,
						},
						onEmit: { ClosedInvite: () => SettingsPageMessage.ClosedMembersInvite() },
					}),
				roles:
					isBound("roles") &&
					Component.child(tabs.roles, {
						key: "roles",
						props: { orgId, grants, isCreateOpen: model.isRolesCreateOpen },
						onEmit: { ClosedCreate: () => SettingsPageMessage.ClosedRolesCreate() },
					}),
				domains:
					isBound("domains") &&
					Component.child(tabs.domains, {
						key: "domains",
						props: { orgId, isAddOpen: model.isDomainsAddOpen },
						onEmit: { ClosedAdd: () => SettingsPageMessage.ClosedDomainsAdd() },
					}),
				mcp:
					isBound("mcp") &&
					Component.child(tabs.mcp, {
						key: "mcp",
						props: { orgId, grants, nowMs: model.nowMs, timeZone },
					}),
				keys:
					isBound("keys") &&
					Component.child(tabs.keys, {
						key: "keys",
						props: {
							orgId,
							grants,
							userId,
							nowMs: model.nowMs,
							timeZone,
							createKind: model.keysCreate,
						},
						onEmit: { ClosedCreate: () => SettingsPageMessage.ClosedKeysCreate() },
					}),
				sso:
					isBound("sso") &&
					Component.child(tabs.sso, {
						key: "sso",
						props: { orgId, grants, isKnownMember: isKnownMember(reads) },
					}),
				"data-platform":
					isBound("data-platform") &&
					Component.child(tabs.dataPlatform, {
						key: "data-platform",
						props: { orgId, nowMs: model.nowMs, timeZone },
					}),
				ingestion:
					isBound("ingestion") &&
					Component.child(tabs.ingestion, {
						key: "ingestion",
						props: {
							orgId,
							// The quick-start storage key: the org in Clerk mode, `default` self-hosted.
							orgKey: props.context.requiresSession ? orgId : "default",
							grants,
							timeZone,
							pinnedNamespace: props.context.pinnedNamespace,
							isHosted: visibility.isClerk,
							initialFramework: props.search.framework ?? null,
							initialSetupTab: props.search.setupTab ?? null,
						},
					}),
				"data-sources":
					isBound("data-sources") &&
					Component.child(tabs.dataSources, {
						key: "data-sources",
						props: {
							orgId,
							canManage: Policy.can(grants, "data_sources:manage"),
							nowMs: model.nowMs,
							timeZone,
							screen: dataSourcesScreenOf(model, props, grants),
						},
						onEmit: {
							ChangedScreen: ({ screen }) =>
								SettingsPageMessage.ChangedDataSourcesScreen({ screen }),
						},
					}),
				automation:
					isBound("automation") &&
					Component.child(tabs.automation, {
						key: "automation",
						props: {
							orgId,
							grants,
							nowMs: model.nowMs,
							timeZone,
							isKnownMember: isKnownMember(reads),
						},
					}),
				"setup-health":
					isBound("setup-health") &&
					Component.child(tabs.setupHealth, {
						key: "setup-health",
						props: { orgId, nowMs: model.nowMs, timeZone },
					}),
				retention:
					isBound("retention") &&
					Component.child(tabs.retention, {
						key: "retention",
						props: {
							orgId,
							grants,
							timeZone,
							canOpenDataPlatform: visibility.canAccessDataPlatform,
						},
					}),
				ai:
					isBound("ai") &&
					Component.child(tabs.ai, {
						key: "ai",
						props: {
							orgId,
							grants,
							// An org in the `aiAutoTriage` rollout (self-hosted has every rollout).
							isTriageAvailable:
								!props.context.requiresSession ||
								(AsyncResult.isSuccess(reads.session) && reads.session.value.hasAiAutoTriage),
						},
					}),
				"audit-log":
					isBound("audit-log") &&
					Component.child(tabs.auditLog, {
						key: "audit-log",
						props: {
							orgId,
							search: props.search,
							nowMs: model.nowMs,
							timeZone,
							isClerk: props.context.requiresSession,
						},
					}),
				"agent-feedback":
					isBound("agent-feedback") &&
					Component.child(tabs.agentFeedback, {
						key: "agent-feedback",
						props: { orgId, search: props.search, nowMs: model.nowMs, timeZone },
					}),
				billing:
					isBound("billing") &&
					Component.child(tabs.billing, {
						key: "billing",
						props: {
							orgId,
							grants,
							isKnownMember: isKnownMember(reads),
							isClerk: props.context.requiresSession,
							nowMs: model.nowMs,
							timeZone,
							isReturning: props.search.checkout === "complete",
							returningPlanId: props.search.checkout_plan ?? null,
						},
						onEmit: {
							SettledCheckout: ({ isConfirmed }) =>
								SettingsPageMessage.SettledCheckout({ isConfirmed }),
						},
					}),
			}
		},
	}).make({
		init: ($) =>
			$.set({
				...SETTINGS_PAGE_ENTRY,
				nowMs: entryNowMs,
				...seed,
			}).run(ReadSettingsClock.make({})),
		update: {
			ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
			OpenedTab: ($, { tab }) =>
				$.model.openedTabs.includes(tab)
					? $.model
					: $.evolve({ openedTabs: [...$.model.openedTabs, tab] }),
			ClickedTab: ($, { tab }) =>
				$.evolve({ deniedTab: null }).run(
					Navigate.make({
						url: hrefOf(
							AppRoute.Settings({ search: { tab, ...auditLogSearchOf($.props.search) } }),
						),
						isReplace: false,
					}),
					// Below `xl` the nav is a sheet over the tab it opens.
					CloseRailSheet.make({}),
				),
			DeniedTab: ($, { tab }) => {
				const { tab: _hidden, ...search } = $.props.search
				return $.evolve({ deniedTab: tab }).run(
					Navigate.make({ url: hrefOf(AppRoute.Settings({ search })), isReplace: true }),
				)
			},
			ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
			ClickedCreateKey: ($) =>
				$.evolve({
					keysCreate: canCreateApiKey({ grants: grantsOf(readsOf($)) }) ? "standard" : "mcp",
				}),
			PickedCreateKeyKind: ($, { kind }) => $.evolve({ keysCreate: kind }),
			ClosedKeysCreate: ($) => $.evolve({ keysCreate: null }),
			ClickedInviteMember: ($) =>
				Policy.can(grantsOf(readsOf($)), "members:manage")
					? $.evolve({ isMembersInviteOpen: true })
					: $.model,
			ClosedMembersInvite: ($) => $.evolve({ isMembersInviteOpen: false }),
			ClickedCreateRole: ($) =>
				Policy.can(grantsOf(readsOf($)), "roles:manage")
					? $.evolve({ isRolesCreateOpen: true })
					: $.model,
			ClosedRolesCreate: ($) => $.evolve({ isRolesCreateOpen: false }),
			ClickedAddDomain: ($) => $.evolve({ isDomainsAddOpen: true }),
			ClosedDomainsAdd: ($) => $.evolve({ isDomainsAddOpen: false }),
			ChangedDataSourcesScreen: ($, { screen }) => $.evolve({ dataSourcesScreen: screen }),
			ClickedReloadFeedback: ($) => $.run(RefreshAgentFeedback.make({})),
			// A confirmed plan also has the root re-read the app's customer (plan gate, quota banners).
			SettledCheckout: ($, { isConfirmed }) =>
				$.run(
					Navigate.make({
						url: hrefOf(AppRoute.Settings({ search: withoutCheckoutReturn($.props.search) })),
						isReplace: true,
						refreshesCustomer: isConfirmed,
					}),
				),
		},
		subscriptions: ($) => {
			const reads = readsOf($)
			const denied = deniedRequestOf(reads)
			const shown = shownTabOf(reads)
			const isBare = isSettingsLoading(reads) || isEmpty(reads)
			return [
				reportRails(SETTINGS_RAIL),
				reportBreadcrumbs(
					isBare
						? [{ label: "Settings" }]
						: [
								{ label: "Settings", href: "/settings" },
								{ label: settingsTabLabels[activeTabOf(reads)] },
							],
				),
				denied !== null &&
					Subscription.make("denied-tab", denied, (tab) =>
						Stream.make(SettingsPageMessage.DeniedTab({ tab })),
					),
				shown !== null &&
					Subscription.make("opened-tab", shown, (tab) =>
						Stream.make(SettingsPageMessage.OpenedTab({ tab })),
					),
			]
		},
		view: (h, model) => {
			const reads = readsOf(h)
			const isLoading = isSettingsLoading(reads)
			const isBare = isLoading || isEmpty(reads)
			const active = activeTabOf(reads)
			const visibility = visibilityOf(reads)
			const note = pageNoteOf(reads, model.deniedTab)
			const ctx = { reads, nowMs: model.nowMs, tabs }
			const grants = grantsOf(reads)
			const dataSourcesScreen = dataSourcesScreenOf(model, h.props, grants)
			const shown = shownTabOf(reads)
			const tabContent = (() => {
				switch (shown) {
					case null:
						return null
					case "general":
						return h.children.general()
					case "members":
						return h.children.members()
					case "roles":
						return h.children.roles()
					case "domains":
						return h.children.domains()
					case "mcp":
						return h.children.mcp()
					case "keys":
						return h.children.keys()
					case "sso":
						return h.children.sso()
					case "data-platform":
						return h.children["data-platform"]()
					case "ingestion":
						return h.children.ingestion()
					case "data-sources":
						return h.children["data-sources"]()
					case "automation":
						return h.children.automation()
					case "setup-health":
						return h.children["setup-health"]()
					case "retention":
						return h.children.retention()
					case "ai":
						return h.children.ai()
					case "audit-log":
						return h.children["audit-log"]()
					case "agent-feedback":
						return h.children["agent-feedback"]()
					case "billing":
						return h.children.billing()
				}
			})()
			/** A tab's "+ Label" button behind `permission`. */
			const gated = (permission: Policy.Permission, label: string, onClick: SettingsPageMessage) =>
				GatedButton(h, { grants, permission, label, onClick })
			const headerActions = isBare
				? undefined
				: active === "keys"
					? KeysHeaderActions(h, {
							grants,
							isRoleUnknown: isRoleUnknown(reads),
							onCreate: SettingsPageMessage.ClickedCreateKey(),
							onPickKind: (kind) => SettingsPageMessage.PickedCreateKeyKind({ kind }),
						})
					: active === "members"
						? gated("members:manage", "Invite member", SettingsPageMessage.ClickedInviteMember())
						: active === "roles"
							? gated("roles:manage", "Create role", SettingsPageMessage.ClickedCreateRole())
							: active === "data-sources"
								? dataSourcesScreen._tag === "List" &&
									AsyncResult.isSuccess(h.queries.dataSources) &&
									h.queries.dataSources.value.length > 0
									? DataSourcesConnect(
											h,
											Policy.can(grants, "data_sources:manage"),
											SettingsPageMessage.ChangedDataSourcesScreen({
												screen: { _tag: "PickKind" },
											}),
										)
									: null
								: active === "domains"
									? // The Foldkit header kept an empty actions slot until the organization was known.
										AsyncResult.isSuccess(h.queries.org) && h.queries.org.value !== null
										? AddDomainButton(h, SettingsPageMessage.ClickedAddDomain())
										: null
									: active === "agent-feedback"
										? RefreshButton(h, {
												label: "Reload",
												isPending: isFeedbackWaiting(h.queries.agentFeedback),
												onRefresh: SettingsPageMessage.ClickedReloadFeedback(),
											})
										: undefined
			return DashboardPage(
				h,
				{
					title: isBare ? undefined : settingsTabLabels[active],
					description: isBare ? undefined : tabDescription(h, ctx, active),
					actions: headerActions,
					width: "settings",
					titleContent: isLoading ? LoadingTitle(h) : undefined,
					filtersLabel: "Settings",
					filters: isBare
						? undefined
						: NavShell(h, visibleSections(visibility), active, (tab) =>
								SettingsPageMessage.ClickedTab({ tab }),
							),
					rails: railSheetsOf(h.props, SettingsPageMessage.ClosedRailSheet()),
				},
				isLoading
					? [LoadingBody(h)]
					: isBare
						? [NoSettings(h)]
						: active === "data-platform" && visibility.isDataPlatformLocked === true
							? [LockedDataPlatform(h)]
							: [note !== null && PageNoteAlert(h, note), tabContent],
			)
		},
	})

export const SETTINGS_TABS: SettingsTabs = {
	general: GeneralTab,
	members: MembersTab,
	roles: RolesTab,
	domains: DomainsTab,
	keys: KeysTab,
	mcp: McpTab,
	billing: BillingTab,
	auditLog: AuditLogTab,
	ai: AiTab,
	retention: RetentionTab,
	setupHealth: SetupHealthTab,
	automation: AutomationTab,
	dataSources: DataSourcesTab,
	ingestion: IngestionTab,
	dataPlatform: DataPlatformTab,
	sso: SsoTab,
	agentFeedback: AgentFeedbackTab,
}

export const SettingsPageNoDeps = makeSettingsPage(SETTINGS_TABS)

export const SettingsPage = SettingsPageNoDeps.pipe(
	Component.provide([
		ReadSettingsSession.layer,
		ReadSettingsCustomer.layer,
		...generalTabLayers,
		...membersTabLayers,
		...rolesTabLayers,
		...domainsTabLayers,
		ReadClerkOrganization.layer,
		...keysTabLayers,
		...mcpTabLayers,
		...billingTabLayers,
		...auditLogTabLayers,
		...aiTabLayers,
		...ingestionTabLayers,
		...dataPlatformTabLayers,
		...retentionTabLayers,
		...setupHealthTabLayers,
		...automationTabLayers,
		...dataSourcesTabLayers,
		...ssoTabLayers,
		...agentFeedbackTabLayers,
		...appRequestsLayer,
	]),
)
