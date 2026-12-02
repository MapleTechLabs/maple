import * as Policy from "@maple/domain/policy"
import { withoutCheckoutReturn } from "../kit/billing/checkout-return"
import { hasBringYourOwnCloudAddOn } from "../kit/billing/plan-gating"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { rowsToV2ApiKeys } from "@maple/web-data/collections/api-keys"
import { Array, Option } from "effect"
import { AsyncData, Command, Update } from "foldkit"
import { AppRoute, hrefOf } from "../../route"
import type { SettingsSearch as SettingsSearchSchema } from "../../route/search"

type SettingsSearch = typeof SettingsSearchSchema.Type
import { type PageContext, PageOutMessage, type PageReturn } from "../contract"
import { FetchSettingsCustomer, FetchSettingsSession, ReadSettingsClock } from "./command"
import { Message } from "./message"
import type { Model, TabModel } from "./model"
import type * as McpMessage from "./mcp/message"
import type * as McpModel from "./mcp/model"
import * as Mcp from "./mcp/update"
import type * as IngestionMessage from "./ingestion/message"
import type * as IngestionModel from "./ingestion/model"
import * as Ingestion from "./ingestion/update"
import * as SetupHealth from "./setup-health/update"
import * as Ai from "./ai/update"
import * as Billing from "./billing/update"
import * as Members from "./members/update"
import * as Roles from "./roles/update"
import * as General from "./general/update"
import * as Domains from "./domains/update"
import * as Sso from "./sso/update"
import * as DataPlatform from "./data-platform/update"
import * as DataSources from "./data-sources/update"
import * as AuditLog from "./audit-log/update"
import * as Automation from "./automation/update"
import * as Retention from "./retention/update"
import type * as KeysMessage from "./keys/message"
import { Message as KeysMessageValue } from "./keys/message"
import type * as KeysModel from "./keys/model"
import * as Keys from "./keys/update"
import {
	resolveActiveSettingsTab,
	type SettingsTab,
	visibleSections,
	visibleTabs,
	type Visibility,
} from "../../native/pages/settings/page/nav"

type Return = PageReturn<Model, Message>
type SettingsRoute = Extract<AppRoute, { readonly _tag: "Settings" }>

export const visibilityOf = (model: Model): Visibility => {
	const grants = grantsOf(model)
	const canManageWarehouse = Policy.can(grants, "warehouse:manage")
	const hasByoc = AsyncData.getOrElse(AsyncData.map(model.customer, hasBringYourOwnCloudAddOn), () => false)
	return {
		isClerk: isClerkAuthEnabled,
		grants,
		canAccessDataPlatform: canManageWarehouse && hasByoc,
		hasDataSources: AsyncData.getOrElse(
			AsyncData.map(model.session, (session) => session.hasDataSources),
			() => false,
		),
		isDataPlatformLocked: isClerkAuthEnabled && canManageWarehouse && !hasByoc,
	}
}

/** The session's permissions: every one off Clerk, none until (or unless) the session answers. */
export const grantsOf = (model: Model): ReadonlyArray<Policy.Permission> =>
	isClerkAuthEnabled
		? AsyncData.getOrElse(
				AsyncData.map(model.session, (session) => session.grants),
				(): ReadonlyArray<Policy.Permission> => [],
			)
		: Policy.allPermissions

/** The session read answered, so the viewer's role is known: only then do tabs say what it lacks. */
export const isKnownMember = (model: Model): boolean =>
	isClerkAuthEnabled &&
	AsyncData.getOrElse(
		AsyncData.map(model.session, () => true),
		() => false,
	)

const isPending = <A, E>(data: AsyncData.AsyncData<A, E>) =>
	AsyncData.isLoading(data) || AsyncData.isIdle(data)

/** The skeleton: the session (Clerk), or the customer while a deep link waits on the gated tab. */
export const isSettingsLoading = (model: Model): boolean =>
	isClerkAuthEnabled &&
	(isPending(model.session) || (model.search.tab === "data-platform" && isPending(model.customer)))

export const activeTabOf = (model: Model): SettingsTab =>
	resolveActiveSettingsTab(model.search.tab, visibleTabs(visibleSections(visibilityOf(model))))

const TAB_TAGS = {
	mcp: "Mcp",
	keys: "Keys",
	ingestion: "Ingestion",
	"setup-health": "SetupHealth",
	ai: "Ai",
	automation: "Automation",
	retention: "Retention",
	"audit-log": "AuditLog",
	"data-platform": "DataPlatform",
	"data-sources": "DataSources",
	general: "General",
	members: "Members",
	roles: "Roles",
	domains: "Domains",
	sso: "Sso",
	billing: "Billing",
} as const satisfies Record<SettingsTab, TabModel["_tag"]>
const tabTag = (tab: SettingsTab): TabModel["_tag"] => TAB_TAGS[tab]

const isTabCurrent = (current: TabModel | null, tab: SettingsTab): boolean =>
	current !== null && current._tag === tabTag(tab)

type TabOf<T extends TabModel["_tag"]> = Extract<TabModel, { readonly _tag: T }>

/** The open tab or a kept one: a kept tab still takes the answers to what it asked for. */
const tabNamed = <T extends TabModel["_tag"]>(model: Model, tag: T): TabOf<T> | undefined =>
	Option.getOrUndefined(
		Array.findFirst(
			[model.tab, ...model.kept],
			(tab): tab is TabOf<T> => tab !== null && tab._tag === tag,
		),
	)

/** Writes a tab back where it lives: open, or kept. */
const putTab = (model: Model, tab: TabModel): Model =>
	model.tab !== null && model.tab._tag === tab._tag
		? { ...model, tab }
		: { ...model, kept: Array.map(model.kept, (kept) => (kept._tag === tab._tag ? tab : kept)) }

/** Closes the open tab, keeping its state for a return. */
const leaveTab = (model: Model): Model =>
	model.tab === null
		? { ...model, tab: null }
		: {
				...model,
				tab: null,
				kept: [...Array.filter(model.kept, (kept) => kept._tag !== model.tab?._tag), model.tab],
			}

const sessionOf = (model: Model) => ({
	grants: grantsOf(model),
	userId: AsyncData.getOrElse(
		AsyncData.map(model.session, (session) => session.userId),
		() => null,
	),
})

/** The Ingestion tab's options: the quick-start key is the org in Clerk mode, `default` self-hosted. */
export const ingestionOptionsOf = (model: Model, context: PageContext): Ingestion.InitOptions => ({
	grants: grantsOf(model),
	orgKey: isClerkAuthEnabled ? context.orgId : "default",
	timeZone: context.timeZone,
	pinnedNamespace: context.pinnedNamespace,
})

const initTab = (model: Model, tab: SettingsTab, context: PageContext): Return => {
	switch (tabTag(tab)) {
		case "Ingestion": {
			const step = Ingestion.init(ingestionOptionsOf(model, context))
			return {
				model: { ...model, tab: { _tag: "Ingestion", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotIngestionMessage({ message }),
				),
			}
		}
		case "Mcp": {
			const step = Mcp.init()
			return {
				model: { ...model, tab: { _tag: "Mcp", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotMcpMessage({ message }),
				),
			}
		}
		case "Keys": {
			const step = Keys.init(sessionOf(model))
			return {
				model: {
					...model,
					tab: {
						_tag: "Keys",
						model: {
							...step.model,
							apiKeys: model.apiKeys,
							isLoadFailed: model.isApiKeysLoadFailed,
						},
					},
				},
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotKeysMessage({ message }),
				),
			}
		}
		case "SetupHealth": {
			const step = SetupHealth.init()
			return {
				model: { ...model, tab: { _tag: "SetupHealth", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotSetupHealthMessage({ message }),
				),
			}
		}
		case "Ai": {
			// An org in the `aiAutoTriage` rollout (self-hosted has every rollout).
			const hasFlag = AsyncData.getOrElse(
				AsyncData.map(model.session, (session) => session.hasAiAutoTriage),
				() => false,
			)
			const step = Ai.init(!isClerkAuthEnabled || hasFlag)
			return {
				model: { ...model, tab: { _tag: "Ai", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotAiMessage({ message }),
				),
			}
		}
		case "Retention": {
			const step = Retention.init(grantsOf(model))
			return {
				model: { ...model, tab: { _tag: "Retention", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotRetentionMessage({ message }),
				),
			}
		}
		case "Automation": {
			const step = Automation.init(grantsOf(model))
			return {
				model: { ...model, tab: { _tag: "Automation", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotAutomationMessage({ message }),
				),
			}
		}
		case "AuditLog": {
			const step = AuditLog.init(model.search)
			return {
				model: { ...model, tab: { _tag: "AuditLog", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotAuditLogMessage({ message }),
				),
			}
		}
		case "DataPlatform": {
			const step = DataPlatform.init()
			return {
				model: { ...model, tab: { _tag: "DataPlatform", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotDataPlatformMessage({ message }),
				),
			}
		}
		case "DataSources": {
			// Connecting is admin-only, so a shared connect link opens the list for members.
			const step = DataSources.init(
				Policy.can(grantsOf(model), "data_sources:manage")
					? model.search
					: { source: model.search.source },
			)
			return {
				model: { ...model, tab: { _tag: "DataSources", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotDataSourcesMessage({ message }),
				),
			}
		}
		case "General": {
			const step = General.init(grantsOf(model))
			return {
				model: { ...model, tab: { _tag: "General", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotGeneralMessage({ message }),
				),
			}
		}
		case "Members": {
			const step = Members.init(grantsOf(model))
			return {
				model: { ...model, tab: { _tag: "Members", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotMembersMessage({ message }),
				),
			}
		}
		case "Roles": {
			const step = Roles.init(grantsOf(model))
			return {
				model: { ...model, tab: { _tag: "Roles", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotRolesMessage({ message }),
				),
			}
		}
		case "Domains": {
			const step = Domains.init()
			return {
				model: { ...model, tab: { _tag: "Domains", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotDomainsMessage({ message }),
				),
			}
		}
		case "Sso": {
			const step = Sso.init(Policy.can(grantsOf(model), "sso:manage"))
			return {
				model: { ...model, tab: { _tag: "Sso", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotSsoMessage({ message }),
				),
			}
		}
		case "Billing": {
			const step = Billing.init(
				grantsOf(model),
				model.search.checkout === "complete",
				isClerkAuthEnabled,
			)
			return {
				model: { ...model, tab: { _tag: "Billing", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotBillingMessage({ message }),
				),
			}
		}
	}
}

/** A kept tab back on screen: its data stays while it reads again. */
const revisitTab = (model: Model, kept: TabModel, context: PageContext): Return => {
	switch (kept._tag) {
		case "Ingestion": {
			const step = Ingestion.revisit(kept.model, ingestionOptionsOf(model, context))
			return {
				model: { ...model, tab: { _tag: "Ingestion", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotIngestionMessage({ message }),
				),
			}
		}
		case "Mcp": {
			const step = Mcp.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Mcp", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotMcpMessage({ message }),
				),
			}
		}
		case "Keys":
			// The key list lives on the page, which kept reading it.
			return {
				model: {
					...model,
					tab: {
						_tag: "Keys",
						model: {
							...kept.model,
							apiKeys: model.apiKeys,
							isLoadFailed: model.isApiKeysLoadFailed,
						},
					},
				},
			}
		case "SetupHealth": {
			const step = SetupHealth.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "SetupHealth", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotSetupHealthMessage({ message }),
				),
			}
		}
		case "Ai": {
			const step = Ai.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Ai", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotAiMessage({ message }),
				),
			}
		}
		case "Retention": {
			const step = Retention.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Retention", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotRetentionMessage({ message }),
				),
			}
		}
		case "Automation": {
			const step = Automation.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Automation", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotAutomationMessage({ message }),
				),
			}
		}
		case "AuditLog": {
			const step = AuditLog.revisit(kept.model, model.search)
			return {
				model: { ...model, tab: { _tag: "AuditLog", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotAuditLogMessage({ message }),
				),
			}
		}
		case "DataPlatform": {
			const step = DataPlatform.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "DataPlatform", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotDataPlatformMessage({ message }),
				),
			}
		}
		case "DataSources": {
			const step = DataSources.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "DataSources", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotDataSourcesMessage({ message }),
				),
			}
		}
		case "General": {
			const step = General.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "General", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotGeneralMessage({ message }),
				),
			}
		}
		case "Domains": {
			const step = Domains.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Domains", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotDomainsMessage({ message }),
				),
			}
		}
		case "Sso": {
			const step = Sso.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Sso", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotSsoMessage({ message }),
				),
			}
		}
		case "Members": {
			const step = Members.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Members", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotMembersMessage({ message }),
				),
			}
		}
		case "Roles": {
			const step = Roles.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Roles", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotRolesMessage({ message }),
				),
			}
		}
		case "Billing": {
			const step = Billing.revisit(kept.model)
			return {
				model: { ...model, tab: { _tag: "Billing", model: step.model } },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotBillingMessage({ message }),
				),
			}
		}
	}
}

/** Opens `tab`, keeping the one left: a kept tab comes back with its data, any other starts fresh. */
const enterTab = (model: Model, tab: SettingsTab, context: PageContext): Return => {
	const left = leaveTab(model)
	return Option.match(
		Array.findFirst(left.kept, (kept) => isTabCurrent(kept, tab)),
		{
			onNone: () => initTab(left, tab, context),
			onSome: (returning) =>
				revisitTab(
					{ ...left, kept: Array.filter(left.kept, (kept) => kept !== returning) },
					returning,
					context,
				),
		},
	)
}

/** Mounts the active tab's section once the nav can resolve it, keeping the previous one. */
const syncTab = (model: Model, context: PageContext): Return => {
	if (isSettingsLoading(model)) return { model: leaveTab(model) }
	const tab = activeTabOf(model)
	// A tab this org cannot open (role or plan) replaces the URL with the default tab.
	if (model.search.tab !== undefined && model.search.tab !== tab) {
		const { tab: _hidden, ...search } = model.search
		return {
			model: {
				...leaveTab(model),
				deniedTab: model.search.tab,
			},
			outMessage: PageOutMessage.RequestedNavigation({
				url: hrefOf(AppRoute.Settings({ search })),
				isReplace: true,
			}),
		}
	}
	// The locked page reads nothing; the tab mounts once the customer shows the add-on.
	if (tab === "data-platform" && visibilityOf(model).isDataPlatformLocked === true)
		return { model: leaveTab(model) }
	if (!isTabCurrent(model.tab, tab)) return enterTab(model, tab, context)
	// The audit log's filters live in the search: a change restarts its list.
	if (model.tab !== null && model.tab._tag === "AuditLog") {
		const step = AuditLog.searchChanged(model.tab.model, model.search)
		return {
			model: { ...model, tab: { _tag: "AuditLog", model: step.model } },
			commands: Command.mapMessages(step.commands ?? [], (message) =>
				Message.GotAuditLogMessage({ message }),
			),
		}
	}
	return { model }
}

/** The audit filters ride along on a tab switch. */
const auditLogSearchOf = (search: SettingsSearch): SettingsSearch => ({
	range: search.range,
	since: search.since,
	until: search.until,
	actor: search.actor,
	actor_type: search.actor_type,
	outcome: search.outcome,
})

export const init = (route: SettingsRoute, context: PageContext): Return => {
	const entered = syncTab(
		{
			search: route.search,
			nowMs: 0,
			session: AsyncData.Loading(),
			customer: AsyncData.Loading(),
			apiKeys: null,
			isApiKeysLoadFailed: false,
			deniedTab: null,
			tab: null,
			kept: [],
		},
		context,
	)
	return {
		...entered,
		commands: [
			ReadSettingsClock(),
			FetchSettingsSession(),
			FetchSettingsCustomer({ orgId: context.orgId, refresh: false }),
			...(entered.commands ?? []),
		],
	}
}

// Only the denied link's own rewrite (no `tab`) keeps its note; picking a tab clears it.
export const routeChanged = (model: Model, route: SettingsRoute, context: PageContext): Return =>
	withRuleStats(changedRoute(model, route, context))

const changedRoute = (model: Model, route: SettingsRoute, context: PageContext): Return =>
	syncTab(
		{
			...model,
			search: route.search,
			deniedTab: route.search.tab === undefined ? model.deniedTab : null,
		},
		context,
	)

const liftIngestion = (
	model: Model,
	current: IngestionModel.Model,
	message: IngestionMessage.Message,
	context: PageContext,
): Return => {
	const step = Ingestion.update(current, message, ingestionOptionsOf(model, context))
	return Update.withOutMessage(
		{
			model: putTab(model, { _tag: "Ingestion", model: step.model }),
			commands: Command.mapMessages(step.commands ?? [], (inner) =>
				Message.GotIngestionMessage({ message: inner }),
			),
		},
		step.outMessage,
	)
}

const liftMcp = (model: Model, current: McpModel.Model, message: McpMessage.Message): Return => {
	const step = Mcp.update(current, message)
	return Update.withOutMessage(
		{
			model: putTab(model, { _tag: "Mcp", model: step.model }),
			commands: Command.mapMessages(step.commands ?? [], (inner) =>
				Message.GotMcpMessage({ message: inner }),
			),
		},
		step.outMessage,
	)
}

const liftKeys = (model: Model, current: KeysModel.Model, message: KeysMessage.Message): Return => {
	const step = Keys.update(current, message)
	return Update.withOutMessage(
		{
			model: putTab(model, { _tag: "Keys", model: step.model }),
			commands: Command.mapMessages(step.commands ?? [], (inner) =>
				Message.GotKeysMessage({ message: inner }),
			),
		},
		step.outMessage,
	)
}

/**
 * `useCheckoutReturn` settled: drop `checkout=complete` from the URL without a history entry. A
 * confirmed plan also has the root re-read the app's customer (plan gate, quota banners).
 */
const clearCheckoutMarker = (model: Model, isConfirmed: boolean) =>
	PageOutMessage.RequestedNavigation({
		url: hrefOf(AppRoute.Settings({ search: withoutCheckoutReturn(model.search) })),
		isReplace: true,
		refreshesCustomer: isConfirmed,
	})

/** Lifts a Billing step: its commands, a stale customer read, and the cleared checkout marker. */
const liftBilling = (model: Model, { step, isCustomerStale, checkout }: Billing.Step): Return => {
	const next = putTab(model, { _tag: "Billing", model: step.model })
	// A cap save, the portal, a plan change or Retry read the customer again. A checkout poll
	// re-reads only this page's copy; the app's waits for the confirmed plan.
	const base: Return = {
		model: isCustomerStale
			? {
					...next,
					customer: Option.getOrElse(AsyncData.revalidate(model.customer), () =>
						AsyncData.Loading(),
					),
				}
			: next,
		commands: [
			...Command.mapMessages(step.commands ?? [], (child) =>
				Message.GotBillingMessage({ message: child }),
			),
			...(isCustomerStale ? [FetchSettingsCustomer({ orgId: null, refresh: true })] : []),
		],
	}
	const outMessage =
		checkout === "Confirmed" || checkout === "TimedOut"
			? (step.outMessage ?? clearCheckoutMarker(model, checkout === "Confirmed"))
			: isCustomerStale && checkout === undefined
				? withCustomerRefresh(step.outMessage)
				: step.outMessage
	return outMessage === undefined ? base : { ...base, outMessage }
}

/** A stale customer is the app's too: the root re-reads it and shows the step's toast, if any. */
const withCustomerRefresh = (out: PageOutMessage | undefined): PageOutMessage =>
	PageOutMessage.RequestedCustomerRefresh(
		out !== undefined && out._tag === "RequestedToast"
			? { toast: { type: out.type, title: out.title, description: out.description } }
			: {},
	)

/** The Billing tab waiting on a checkout return reads every customer answer for the plan. */
const settleCheckout = (ret: Return): Return => {
	const { model, commands, outMessage } = ret
	// A kept Billing tab still polls a checkout return, so it settles here too.
	const billing = tabNamed(model, "Billing")
	if (billing === undefined || !AsyncData.isSuccess(model.customer)) return ret
	const settled = Billing.customerChanged(billing.model, model.customer.data)
	if (settled === null) return ret
	const lifted = liftBilling(model, settled)
	return Update.withOutMessage(
		{ model: lifted.model, commands: [...(commands ?? []), ...(lifted.commands ?? [])] },
		outMessage ?? lifted.outMessage,
	)
}

/** A Billing tab on screen reads the rule stats once the customer and clock give it a cycle. */
const withRuleStats = (ret: Return): Return => {
	const billing = tabNamed(ret.model, "Billing")
	if (billing === undefined) return ret
	const customer = AsyncData.getOrElse(ret.model.customer, () => null)
	const step = Billing.requestRuleStats(billing.model, customer, ret.model.nowMs)
	if (step === null) return ret
	const lifted = liftBilling(ret.model, { step, isCustomerStale: false })
	return { ...ret, model: lifted.model, commands: [...(ret.commands ?? []), ...(lifted.commands ?? [])] }
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	withRuleStats(updateMessage(model, message, context))

const updateMessage = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		ReadClock: ({ nowMs }) => ({ model: { ...model, nowMs } }),
		CompletedFetchSession: ({ result }) =>
			settleCheckout(syncTab({ ...model, session: AsyncData.settle(model.session, result) }, context)),
		CompletedFetchCustomer: ({ result }) =>
			settleCheckout(
				syncTab({ ...model, customer: AsyncData.settle(model.customer, result) }, context),
			),
		GotSetupHealthMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "SetupHealth")
			if (tab === undefined) return { model }
			const step = SetupHealth.update(tab.model, inner)
			return {
				model: putTab(model, { _tag: "SetupHealth", model: step.model }),
				commands: Command.mapMessages(step.commands ?? [], (child) =>
					Message.GotSetupHealthMessage({ message: child }),
				),
			}
		},
		GotAiMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Ai")
			if (tab === undefined) return { model }
			const step = Ai.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "Ai", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotAiMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotRetentionMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Retention")
			if (tab === undefined) return { model }
			const step = Retention.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "Retention", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotRetentionMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotAutomationMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Automation")
			if (tab === undefined) return { model }
			const step = Automation.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "Automation", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotAutomationMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotAuditLogMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "AuditLog")
			if (tab === undefined) return { model }
			const step = AuditLog.update(tab.model, inner, model.search)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "AuditLog", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotAuditLogMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotDataPlatformMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "DataPlatform")
			if (tab === undefined) return { model }
			const step = DataPlatform.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "DataPlatform", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotDataPlatformMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotDataSourcesMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "DataSources")
			if (tab === undefined) return { model }
			const step = DataSources.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "DataSources", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotDataSourcesMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotGeneralMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "General")
			if (tab === undefined) return { model }
			const step = General.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "General", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotGeneralMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotMembersMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Members")
			if (tab === undefined) return { model }
			const step = Members.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "Members", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotMembersMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotRolesMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Roles")
			if (tab === undefined) return { model }
			const step = Roles.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "Roles", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotRolesMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotDomainsMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Domains")
			if (tab === undefined) return { model }
			const step = Domains.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "Domains", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotDomainsMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotSsoMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Sso")
			if (tab === undefined) return { model }
			const step = Sso.update(tab.model, inner)
			return Update.withOutMessage(
				{
					model: putTab(model, { _tag: "Sso", model: step.model }),
					commands: Command.mapMessages(step.commands ?? [], (child) =>
						Message.GotSsoMessage({ message: child }),
					),
				},
				step.outMessage,
			)
		},
		GotBillingMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Billing")
			if (tab === undefined) return { model }
			const customer = AsyncData.getOrElse(model.customer, () => null)
			return liftBilling(model, Billing.update(tab.model, inner, customer, model.nowMs))
		},
		GotIngestionMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Ingestion")
			return tab === undefined ? { model } : liftIngestion(model, tab.model, inner, context)
		},
		ClickedTab: ({ tab }) => ({
			model,
			outMessage: PageOutMessage.RequestedNavigation({
				url: hrefOf(AppRoute.Settings({ search: { tab, ...auditLogSearchOf(model.search) } })),
				isReplace: false,
			}),
		}),
		GotMcpMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Mcp")
			return tab === undefined ? { model } : liftMcp(model, tab.model, inner)
		},
		GotKeysMessage: ({ message: inner }) => {
			const tab = tabNamed(model, "Keys")
			if (tab === undefined) return { model }
			// A retry re-arms the page's load watcher over the reconnected collections.
			const next = inner._tag === "ClickedRetryLoad" ? { ...model, isApiKeysLoadFailed: false } : model
			return liftKeys(next, tab.model, inner)
		},
		UpdatedApiKeys: ({ orgId, rows }) => {
			if (orgId !== context.orgId) return { model }
			const apiKeys = rowsToV2ApiKeys(rows)
			const next = { ...model, apiKeys, isApiKeysLoadFailed: false }
			return next.tab !== null && next.tab._tag === "Keys"
				? liftKeys(next, next.tab.model, KeysMessageValue.UpdatedApiKeys({ rows: apiKeys }))
				: { model: next }
		},
		FailedLoadApiKeys: ({ orgId }) => {
			if (orgId !== context.orgId || model.apiKeys !== null) return { model }
			const next = { ...model, isApiKeysLoadFailed: true }
			return next.tab !== null && next.tab._tag === "Keys"
				? liftKeys(next, next.tab.model, KeysMessageValue.FailedLoadApiKeys())
				: { model: next }
		},
	})
