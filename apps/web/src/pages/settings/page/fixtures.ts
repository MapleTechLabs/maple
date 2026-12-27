/** The /settings page on fixture data, for its tests and lab entries: no API, no writes. */
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Effect, Layer, Option, Stream } from "effect"
import type { RoleListResponse } from "@maple/domain/http"
import type { SettingsSearch } from "../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { ListMcpConnections, ListMcpTools } from "../../../queries/mcp-settings"
import {
	ReadSettingsCustomer,
	ReadSettingsSession,
	type SettingsSession,
} from "../../../queries/settings-session"
import {
	type AdminsInfo,
	type OrgInfo,
	ReadClerkOrganization,
	ReadOrganizationAdmins,
} from "../../../queries/settings-general"
import {
	DeleteOrganization,
	LeaveOrganization,
	PickLogo,
	RenameOrganization,
	SetLogo,
	SwitchAwayFromOrganization,
} from "../general/commands"
import { seededGeneralTab } from "../general/GeneralTab"
import type { GeneralTabModel } from "../general/model"
import { CreateApiKey } from "../keys/create-key"
import { RevokeApiKey, seededKeysTab } from "../keys/KeysTab"
import type { KeysTabModel } from "../keys/model"
import { RollApiKey } from "../keys/RollKeyDialog"
import { McpTab, RevokeMcpConnection } from "../mcp/McpTab"
import { ApiKeyRows, type LiveApiKeys } from "../../../queries/settings-keys"
import { makeSettingsPage, type SettingsPageModel } from "./SettingsPage"
import {
	CLERK_PAGE_SIZE,
	type InvitationRow,
	ListInvitations,
	ListMembers,
	type MemberRow,
} from "../../../queries/settings-members"
import { ListOrgRoles, ListRoleHolders } from "../../../queries/settings-roles"
import type { RoleMembersResponse } from "@maple/domain/http"
import { roleList } from "../roles/test-roles"
import {
	InviteMember,
	RemoveMember,
	ResendInvitation,
	RevokeInvitation,
	SetMemberRole,
	TrackMemberInvited,
} from "../members/commands"
import { seededMembersTab } from "../members/MembersTab"
import type { MembersTabModel } from "../members/model"
import { CreateRole, DeleteRole, RetryRoles } from "../roles/commands"
import type { RolesTabModel } from "../roles/model"
import { seededRolesTab } from "../roles/RolesTab"
import { type DomainRow, ListDomains } from "../../../queries/settings-domains"
import {
	AddDomain,
	AttemptDomainCode,
	RemoveDomain,
	RetryDomains,
	SendDomainCode,
	SetDomainEnrollment,
} from "../domains/commands"
import { seededDomainsTab } from "../domains/DomainsTab"
import type { DomainsTabModel } from "../domains/model"
import type {
	AiCreditUsageResponse,
	BillingAccount,
	BillingAccountUsageResponse,
	BillingInvoice,
	BillingProfile,
	BillingUsage,
	CatalogPlan,
	DailySpendResponse,
} from "@maple/domain/http"
import type { V2IngestRuleStats } from "@maple/domain/http/v2"
import { ReadAiCreditUsage } from "../../../queries/ai-credits"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ListBillingInvoices,
	ListBillingOrgChoices,
	ListBillingPlans,
	type OrgChoice,
	type ProfileFailure,
	ReadBillingAccount,
	ReadBillingAccountUsage,
	ReadBillingProfile,
	ReadBillingRuleStats,
	ReadBillingUsage,
	ReadDailySpend,
} from "../../../queries/settings-billing"
import {
	AttachBillingPlan,
	LinkBillingOrg,
	OpenBillingPortal,
	RedirectToBilling,
	RefreshBilling,
	SaveBillingCap,
	ScrollToBillingUsage,
	TrackBillingProduct,
	UnlinkBillingOrg,
} from "../billing/commands"
import { seededBillingTab } from "../billing/BillingTab"
import {
	RefreshAgentFeedback,
	seededAgentFeedbackTab,
	SetAgentFeedbackStatus,
} from "../agent-feedback/AgentFeedbackTab"
import type { AgentFeedbackTabModel } from "../agent-feedback/model"
import { ListAgentFeedback } from "../../../queries/settings-agent-feedback"
import type { AgentFeedbackListResponse } from "@maple/domain/http"
import { RefreshAuditLog, ScrollToAuditEntry, seededAuditLogTab } from "../audit-log/AuditLogTab"
import type { AuditLogTabModel } from "../audit-log/model"
import {
	AttachOpenRouterAddOn,
	OpenAddOnCheckout,
	RefreshOpenRouterKey,
	RemoveOpenRouterKey,
	RetryAiReads,
	SaveOpenRouterKey,
	seededAiTab,
	UpdateAiTriage,
} from "../ai/AiTab"
import type { AiTabModel } from "../ai/model"
import {
	ListRetentionSources,
	ReadRetentionPolicy,
	type RetentionTabModel,
	RetryRetention,
	SaveRetention,
	seededRetentionTab,
	type SourceName,
} from "../retention/RetentionTab"
import type { V2RetentionPolicy, V2SetupAudit } from "@maple/domain/http/v2"
import type {
	AlertDestinationDocument,
	GroupingConfigDocument,
	ErrorNotificationPolicyDocument,
	IssueEscalationAttemptsResponse,
	IssueEscalationPolicyDocument,
} from "@maple/domain/http"
import {
	type AutomationTabModel,
	EvaluateEscalationPolicy,
	RetryAutomationRead,
	SaveEscalationPolicy,
	seededAutomationTab,
} from "../automation/AutomationTab"
import {
	type ErrorNotificationsModel,
	RefreshErrorNotificationPolicy,
	SaveErrorNotificationPolicy,
} from "../automation/ErrorNotifications"
import { type GroupingRulesModel, RefreshGroupingRules, SaveGroupingRules } from "../automation/GroupingRules"
import {
	CreateDataSource,
	DeleteDataSource,
	RefreshDataSourceCatalog,
	RefreshDataSources,
	seededDataSourcesTab,
	TestDataSource,
	UpdateCatalogEntry,
	UpdateDataSource,
} from "../data-sources/DataSourcesTab"
import type { DataSourcesTabModel } from "../data-sources/model"
import { ListDataSources, ReadDataSourceCatalog } from "../../../queries/settings-data-sources"
import type { V2DataSource, V2DataSourceCatalog } from "@maple/domain/http/v2"
import {
	ListRecentEscalations,
	ReadErrorNotificationPolicy,
	ReadEscalationDestinations,
	ReadEscalationPolicy,
	ReadGroupingRules,
} from "../../../queries/settings-automation"
import {
	ReadSetupAudit,
	RerunSetupAudit,
	type SetupHealthTabModel,
	seededSetupHealthTab,
} from "../setup-health/SetupHealthTab"
import { ReadAiTriageSettings, ReadOpenRouterKey } from "../../../queries/settings-ai"
import type { AiTriageSettingsDocument, OpenRouterKeyDocument } from "@maple/domain/http"
import {
	type AuditPage,
	ListAuditEntries,
	ListAuditMembers,
	type PersonOption,
} from "../../../queries/settings-audit"
import type { BillingTabModel } from "../billing/model"
import {
	ApplyClickHouseSchema,
	DisconnectClickHouse,
	DownloadCollectorConfig,
	RefreshDataPlatform,
	SaveClickHouseConnection,
	seededDataPlatformTab,
} from "../data-platform/DataPlatformTab"
import type { DataPlatformTabModel } from "../data-platform/model"
import {
	ReadClickHouseApplyStatus,
	ReadClickHouseCollectorConfig,
	ReadClickHouseSchemaDiff,
	ReadClickHouseSettings,
	ReadWarehouseTotals,
	type WarehouseTotals,
} from "../../../queries/settings-data-platform"
import type {
	OrgClickHouseApplySchemaStatus,
	OrgClickHouseCollectorConfigResponse,
	OrgClickHouseSchemaDiffResponse,
	OrgClickHouseSettingsResponse,
} from "@maple/domain/http"
import {
	ApplyRecommendation,
	DeleteIngestRule,
	DeleteMapping,
	MoveIngestRules,
	RefreshIngestion,
	ResetOverviewChecklist,
	RollIngestKey,
	SaveQuickStartFramework,
	seededIngestionTab,
	SendIngestionTestTrace,
	ToggleIngestRule,
	ToggleMapping,
	TriageRecommendation,
} from "../ingestion/IngestionTab"
import {
	AgentMessage,
	LoadAgentRun,
	MintHandoff,
	ResolveArm,
	TrackAgentEvent,
} from "../../onboarding/quick-start/agent-messages"
import { SaveAttributeMapping } from "../ingestion/MappingDialog"
import type { IngestionTabModel } from "../ingestion/model"
import { ListAttributeMappings, ListRecommendations } from "../../../queries/recommendations"
import {
	ListIngestRules,
	type OverviewRow,
	ReadIngestKeys,
	ReadIngestOverview,
	ReadIngestRuleStats,
	ReadIngestRuleSuggestions,
	ReadMappingAttributeKeys,
} from "../../../queries/settings-ingestion"
import { ReadQuickStart } from "../../../queries/overview"
import { DEFAULT_QUICK_START_STATE, type QuickStartState } from "../../onboarding/model/quick-start-state"
import type {
	V2AttributeMapping,
	V2IngestKeys,
	V2IngestRule,
	V2IngestRuleSuggestions,
	V2Recommendation,
} from "@maple/domain/http/v2"
import { AddBillingTaxId, RemoveBillingTaxId, SaveBillingDetails } from "../billing/DetailsDialog"
import type { EnterpriseSsoDocument } from "@maple/domain/http"
import { ListSsoMembers, ReadEnterpriseSso, type SsoMemberOption } from "../../../queries/settings-sso"
import { AttachSsoAddOn, IssueScimToken, OpenSsoAddOnCheckout, RefreshSso, WriteSso } from "../sso/commands"
import type { SsoTabModel } from "../sso/model"
import { seededSsoTab } from "../sso/SsoTab"

export const SETTINGS_NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

type Answer<A> = Effect.Effect<A, LoadFailure> | null

/** What each read answers; `null` never answers (still loading). */
export type SettingsAnswers = Readonly<{
	session?: Answer<SettingsSession> | undefined
	customer?: Answer<BillingCustomer> | undefined
	org?: Answer<OrgInfo | null> | undefined
	admins?: Answer<AdminsInfo> | undefined
	/** The live keys; `null` never answers (still syncing). */
	keys?: LiveApiKeys | null | undefined
	/** Every member, served ten to a page; `total` defaults to their count. */
	members?: Answer<ListAnswer<MemberRow>> | undefined
	invitations?: Answer<ListAnswer<InvitationRow>> | undefined
	roles?: Answer<RoleListResponse> | undefined
	/** Who holds the role on the delete dialog; never answers unless given. */
	holders?: Answer<RoleMembersResponse> | undefined
	domains?: Answer<ReadonlyArray<DomainRow>> | undefined
	/** The Billing tab's reads; each never answers unless given. */
	billing?: BillingAnswers | undefined
	/** The audit log's pages, in order; never answers unless given. */
	auditPages?: Answer<ReadonlyArray<AuditPage>> | undefined
	auditMembers?: ReadonlyArray<PersonOption> | undefined
	/** The AI tab's reads; each never answers unless given. */
	openRouterKey?: Answer<OpenRouterKeyDocument> | undefined
	aiTriage?: Answer<AiTriageSettingsDocument> | undefined
	/** The Retention tab's reads; each never answers unless given. */
	retention?: Answer<V2RetentionPolicy> | undefined
	retentionSources?: Answer<ReadonlyArray<SourceName>> | undefined
	/** The setup audit; never answers unless given. */
	setupAudit?: Answer<V2SetupAudit> | undefined
	/** The Automation tab's reads; each never answers unless given (the destinations stay syncing). */
	errorNotificationPolicy?: Answer<ErrorNotificationPolicyDocument> | undefined
	escalationPolicy?: Answer<IssueEscalationPolicyDocument> | undefined
	escalationAttempts?: Answer<IssueEscalationAttemptsResponse> | undefined
	escalationDestinations?: ReadonlyArray<AlertDestinationDocument> | undefined
	groupingRules?: Answer<GroupingConfigDocument> | undefined
	/** The Data sources tab's reads; each never answers unless given. */
	dataSources?: Answer<ReadonlyArray<V2DataSource>> | undefined
	dataSourceCatalog?: Answer<V2DataSourceCatalog> | undefined
	/** The Ingestion tab's reads; each never answers unless given (the quick start reads its default). */
	ingestOverview?: Answer<ReadonlyArray<OverviewRow>> | undefined
	ingestKeys?: Answer<V2IngestKeys> | undefined
	recommendations?: Answer<ReadonlyArray<V2Recommendation>> | undefined
	mappings?: Answer<ReadonlyArray<V2AttributeMapping>> | undefined
	ingestRules?: Answer<ReadonlyArray<V2IngestRule>> | undefined
	ingestRuleStats?: Answer<V2IngestRuleStats> | undefined
	ingestRuleSuggestions?: Answer<V2IngestRuleSuggestions> | undefined
	attributeKeys?: Answer<ReadonlyArray<string>> | undefined
	quickStart?: QuickStartState | undefined
	/** The Data platform tab's reads; each never answers unless given. */
	clickHouseSettings?: Answer<OrgClickHouseSettingsResponse> | undefined
	clickHouseDiff?: Answer<OrgClickHouseSchemaDiffResponse> | undefined
	clickHouseApplyStatus?: Answer<OrgClickHouseApplySchemaStatus> | undefined
	clickHouseCollectorConfig?: Answer<OrgClickHouseCollectorConfigResponse> | undefined
	warehouseTotals?: Answer<WarehouseTotals> | undefined
	/** The SSO & SCIM tab's reads; each never answers unless given. */
	sso?: Answer<EnterpriseSsoDocument> | undefined
	ssoMembers?: Answer<ReadonlyArray<SsoMemberOption>> | undefined
	/** The agent feedback's first page; never answers unless given. */
	agentFeedback?: Answer<AgentFeedbackListResponse> | undefined
}>

export type BillingAnswers = Readonly<{
	plans?: Answer<ReadonlyArray<CatalogPlan>> | undefined
	usage?: Answer<BillingUsage> | undefined
	daily?: Answer<DailySpendResponse> | undefined
	aiUsage?: Answer<AiCreditUsageResponse> | undefined
	account?: Answer<BillingAccount> | undefined
	invoices?: Answer<ReadonlyArray<BillingInvoice>> | undefined
	profile?: Effect.Effect<BillingProfile, ProfileFailure> | null | undefined
	accountUsage?: Answer<BillingAccountUsageResponse> | undefined
	orgChoices?: Answer<ReadonlyArray<OrgChoice>> | undefined
	ruleStats?: Answer<V2IngestRuleStats> | undefined
}>

/** A Clerk list as the fixtures serve it: the rows, and the total Clerk reports. */
export type ListAnswer<Row> = Readonly<{ rows: ReadonlyArray<Row>; total?: number | undefined }>

/** The page of `list` a cursor names, as the Clerk list reads answer it. */
const pageOf = <Row>(list: ListAnswer<Row>, cursor: Option.Option<number>) => {
	const page = Option.getOrElse(cursor, () => 1)
	return {
		rows: list.rows.slice(
			Num.multiply(Num.decrement(page), CLERK_PAGE_SIZE),
			Num.multiply(page, CLERK_PAGE_SIZE),
		),
		total: list.total ?? list.rows.length,
		page,
	}
}

const pagedAnswer = <Row>(value: Answer<ListAnswer<Row>> | undefined, cursor: Option.Option<number>) =>
	Effect.map(answer(value, { rows: [] }), (list) => pageOf(list, cursor))

export const sessionOf = (grants: ReadonlyArray<Policy.Permission>): SettingsSession => ({
	grants,
	userId: "user_viewer",
	hasAiAutoTriage: true,
	hasDataSources: true,
})

const answer = <A>(value: Answer<A> | undefined, fallback: A) =>
	value === undefined ? Effect.succeed(fallback) : (value ?? Effect.never)

const fixtureData = (answers: SettingsAnswers) =>
	Layer.mergeAll(
		ReadSettingsSession.toLayer(() => answer(answers.session, sessionOf(Policy.allPermissions))),
		ReadSettingsCustomer.toLayer(() =>
			answer(answers.customer, new BillingCustomer({ id: "org_parity", subscriptions: [] })),
		),
		ReadClerkOrganization.toLayer(() => answer(answers.org, null)),
		ReadOrganizationAdmins.toLayer(() => answer(answers.admins, { count: 2, firstAdminName: null })),
		RenameOrganization.toLayer(() => Effect.never),
		PickLogo.toLayer(() => Effect.void),
		SetLogo.toLayer(() => Effect.never),
		LeaveOrganization.toLayer(() => Effect.never),
		DeleteOrganization.toLayer(() => Effect.never),
		SwitchAwayFromOrganization.toLayer(() => Effect.never),
		ListMcpConnections.toLayer(() => Effect.succeed([])),
		ListMcpTools.toLayer(() => Effect.succeed([])),
		RevokeMcpConnection.toLayer(() => Effect.never),
		CreateApiKey.toLayer(() => Effect.never),
		ApiKeyRows.toLayer(() =>
			answers.keys === null
				? Stream.never
				: Stream.make(answers.keys ?? { _tag: "Rows" as const, rows: [] }),
		),
		RevokeApiKey.toLayer(() => Effect.never),
		ListMembers.toLayer((_args, cursor) => pagedAnswer(answers.members, cursor)),
		ListInvitations.toLayer((_args, cursor) => pagedAnswer(answers.invitations, cursor)),
		ListOrgRoles.toLayer(() => answer(answers.roles, roleList([]))),
		InviteMember.toLayer(() => Effect.never),
		TrackMemberInvited.toLayer(() => Effect.void),
		SetMemberRole.toLayer(() => Effect.never),
		RemoveMember.toLayer(() => Effect.never),
		RevokeInvitation.toLayer(() => Effect.never),
		ResendInvitation.toLayer(() => Effect.never),
		ListRoleHolders.toLayer(() => answers.holders ?? Effect.never),
		CreateRole.toLayer(() => Effect.never),
		DeleteRole.toLayer(() => Effect.never),
		RetryRoles.toLayer(() => Effect.void),
		ListDomains.toLayer(() => answer(answers.domains, [])),
		AddDomain.toLayer(() => Effect.never),
		SendDomainCode.toLayer(() => Effect.never),
		AttemptDomainCode.toLayer(() => Effect.never),
		SetDomainEnrollment.toLayer(() => Effect.never),
		RemoveDomain.toLayer(() => Effect.never),
		RetryDomains.toLayer(() => Effect.void),
		RollApiKey.toLayer(() => Effect.never),
		ListBillingPlans.toLayer(() => answers.billing?.plans ?? Effect.never),
		ReadBillingUsage.toLayer(() => answers.billing?.usage ?? Effect.never),
		ReadDailySpend.toLayer(() => answers.billing?.daily ?? Effect.never),
		ReadAiCreditUsage.toLayer(() => answers.billing?.aiUsage ?? Effect.never),
		ReadBillingAccount.toLayer(() => answers.billing?.account ?? Effect.never),
		ListBillingInvoices.toLayer(() => answers.billing?.invoices ?? Effect.never),
		ReadBillingProfile.toLayer(() => answers.billing?.profile ?? Effect.never),
		ReadBillingAccountUsage.toLayer(() => answers.billing?.accountUsage ?? Effect.never),
		ListBillingOrgChoices.toLayer(() => answers.billing?.orgChoices ?? Effect.never),
		ReadBillingRuleStats.toLayer(() => answers.billing?.ruleStats ?? Effect.never),
		ReadThemeColors.toLayer(() => Stream.make({})),
		LoadChartRuntime.toLayer(() => Effect.never),
		RefreshBilling.toLayer(() => Effect.void),
		OpenBillingPortal.toLayer(() => Effect.never),
		RedirectToBilling.toLayer(() => Effect.void),
		SaveBillingCap.toLayer(() => Effect.never),
		AttachBillingPlan.toLayer(() => Effect.never),
		TrackBillingProduct.toLayer(() => Effect.void),
		ScrollToBillingUsage.toLayer(() => Effect.void),
		LinkBillingOrg.toLayer(() => Effect.never),
		UnlinkBillingOrg.toLayer(() => Effect.never),
		SaveBillingDetails.toLayer(() => Effect.never),
		AddBillingTaxId.toLayer(() => Effect.never),
		RemoveBillingTaxId.toLayer(() => Effect.never),
		ListAuditEntries.toLayer((_args, cursor) =>
			answers.auditPages === undefined || answers.auditPages === null
				? Effect.never
				: Effect.flatMap(answers.auditPages, (pages) => {
						const index = Option.isNone(cursor) ? 0 : Number(cursor.value.cursor)
						return pages[index] === undefined ? Effect.never : Effect.succeed(pages[index])
					}),
		),
		ListAuditMembers.toLayer(() => Effect.succeed(answers.auditMembers ?? [])),
		RefreshAuditLog.toLayer(() => Effect.void),
		ScrollToAuditEntry.toLayer(() => Effect.void),
		ReadOpenRouterKey.toLayer(() => answers.openRouterKey ?? Effect.never),
		ReadAiTriageSettings.toLayer(() => answers.aiTriage ?? Effect.never),
		RetryAiReads.toLayer(() => Effect.void),
		SaveOpenRouterKey.toLayer(() => Effect.never),
		RemoveOpenRouterKey.toLayer(() => Effect.never),
		AttachOpenRouterAddOn.toLayer(() => Effect.never),
		RefreshOpenRouterKey.toLayer(() => Effect.void),
		OpenAddOnCheckout.toLayer(() => Effect.void),
		UpdateAiTriage.toLayer(() => Effect.never),
		ReadRetentionPolicy.toLayer(() => answers.retention ?? Effect.never),
		ListRetentionSources.toLayer(() => answers.retentionSources ?? Effect.never),
		SaveRetention.toLayer(() => Effect.never),
		RetryRetention.toLayer(() => Effect.void),
		ReadSetupAudit.toLayer(() => answers.setupAudit ?? Effect.never),
		RerunSetupAudit.toLayer(() => Effect.void),
		ReadErrorNotificationPolicy.toLayer(() => answers.errorNotificationPolicy ?? Effect.never),
		SaveErrorNotificationPolicy.toLayer(() => Effect.never),
		RefreshErrorNotificationPolicy.toLayer(() => Effect.void),
		ReadEscalationPolicy.toLayer(() => answers.escalationPolicy ?? Effect.never),
		ListRecentEscalations.toLayer(() => answers.escalationAttempts ?? Effect.never),
		ReadEscalationDestinations.toLayer(() =>
			answers.escalationDestinations === undefined
				? Stream.never
				: Stream.make(answers.escalationDestinations),
		),
		ReadGroupingRules.toLayer(() => answers.groupingRules ?? Effect.never),
		SaveEscalationPolicy.toLayer(() => Effect.never),
		EvaluateEscalationPolicy.toLayer(() => Effect.never),
		RetryAutomationRead.toLayer(() => Effect.void),
		SaveGroupingRules.toLayer(() => Effect.never),
		RefreshGroupingRules.toLayer(() => Effect.void),
		ListDataSources.toLayer(() => answers.dataSources ?? Effect.never),
		ReadDataSourceCatalog.toLayer(() => answers.dataSourceCatalog ?? Effect.never),
		CreateDataSource.toLayer(() => Effect.never),
		UpdateDataSource.toLayer(() => Effect.never),
		TestDataSource.toLayer(() => Effect.never),
		RefreshDataSourceCatalog.toLayer(() => Effect.never),
		UpdateCatalogEntry.toLayer(() => Effect.never),
		DeleteDataSource.toLayer(() => Effect.never),
		RefreshDataSources.toLayer(() => Effect.void),
		ReadIngestOverview.toLayer(() => answers.ingestOverview ?? Effect.never),
		ReadIngestKeys.toLayer(() => answers.ingestKeys ?? Effect.never),
		ListRecommendations.toLayer(() => answers.recommendations ?? Effect.never),
		ListAttributeMappings.toLayer(() => answers.mappings ?? Effect.never),
		ListIngestRules.toLayer(() => answers.ingestRules ?? Effect.never),
		ReadIngestRuleStats.toLayer(() => answers.ingestRuleStats ?? Effect.never),
		ReadIngestRuleSuggestions.toLayer(() => answers.ingestRuleSuggestions ?? Effect.never),
		ReadMappingAttributeKeys.toLayer(() => answers.attributeKeys ?? Effect.never),
		ReadQuickStart.toLayer(() => Effect.succeed(answers.quickStart ?? DEFAULT_QUICK_START_STATE)),
		RefreshIngestion.toLayer(() => Effect.void),
		ResetOverviewChecklist.toLayer(() => Effect.never),
		RollIngestKey.toLayer(() => Effect.never),
		SaveQuickStartFramework.toLayer(() => Effect.never),
		SendIngestionTestTrace.toLayer(() => Effect.never),
		ResolveArm.toLayer(() => Effect.succeed(AgentMessage.ResolvedArm({ arm: "handoff" }))),
		MintHandoff.toLayer(() => Effect.never),
		LoadAgentRun.toLayer(() => Effect.succeed(AgentMessage.SucceededLoadRun({ run: null }))),
		TrackAgentEvent.toLayer(() => Effect.succeed(AgentMessage.CompletedTrack())),
		ApplyRecommendation.toLayer(() => Effect.never),
		TriageRecommendation.toLayer(() => Effect.never),
		ToggleMapping.toLayer(() => Effect.never),
		DeleteMapping.toLayer(() => Effect.never),
		ToggleIngestRule.toLayer(() => Effect.never),
		MoveIngestRules.toLayer(() => Effect.never),
		DeleteIngestRule.toLayer(() => Effect.never),
		SaveAttributeMapping.toLayer(() => Effect.never),
		ReadClickHouseSettings.toLayer(() => answers.clickHouseSettings ?? Effect.never),
		ReadClickHouseSchemaDiff.toLayer(() => answers.clickHouseDiff ?? Effect.never),
		ReadClickHouseApplyStatus.toLayer(() => answers.clickHouseApplyStatus ?? Effect.never),
		ReadClickHouseCollectorConfig.toLayer(() => answers.clickHouseCollectorConfig ?? Effect.never),
		ReadWarehouseTotals.toLayer(() => answers.warehouseTotals ?? Effect.never),
		RefreshDataPlatform.toLayer(() => Effect.void),
		SaveClickHouseConnection.toLayer(() => Effect.never),
		DisconnectClickHouse.toLayer(() => Effect.never),
		ApplyClickHouseSchema.toLayer(() => Effect.never),
		DownloadCollectorConfig.toLayer(() => Effect.void),
		ReadEnterpriseSso.toLayer(() => answers.sso ?? Effect.never),
		ListSsoMembers.toLayer(() => answers.ssoMembers ?? Effect.never),
		WriteSso.toLayer(() => Effect.never),
		IssueScimToken.toLayer(() => Effect.never),
		AttachSsoAddOn.toLayer(() => Effect.never),
		OpenSsoAddOnCheckout.toLayer(() => Effect.void),
		RefreshSso.toLayer(() => Effect.void),
		ListAgentFeedback.toLayer(() => answers.agentFeedback ?? Effect.never),
		RefreshAgentFeedback.toLayer(() => Effect.void),
		SetAgentFeedbackStatus.toLayer(() => Effect.never),
	)

/** The page's props in `org_parity` at UTC on a desktop viewport; Clerk mode reads the session. */
export const settingsFixtureProps = (
	search: typeof SettingsSearch.Type = {},
	requiresSession = true,
	orgId = "org_parity",
) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession }),
	media: DESKTOP_MEDIA,
})

export type SettingsSeeds = Readonly<{
	page?: Partial<SettingsPageModel> | undefined
	general?: Partial<GeneralTabModel> | undefined
	keys?: Partial<KeysTabModel> | undefined
	members?: Partial<MembersTabModel> | undefined
	roles?: Partial<RolesTabModel> | undefined
	domains?: Partial<DomainsTabModel> | undefined
	billing?: Partial<BillingTabModel> | undefined
	auditLog?: Partial<AuditLogTabModel> | undefined
	ai?: Partial<AiTabModel> | undefined
	retention?: Partial<RetentionTabModel> | undefined
	setupHealth?: Partial<SetupHealthTabModel> | undefined
	automation?: Partial<AutomationTabModel> | undefined
	errorNotifications?: Partial<ErrorNotificationsModel> | undefined
	groupingRules?: Partial<GroupingRulesModel> | undefined
	dataSources?: Partial<DataSourcesTabModel> | undefined
	ingestion?: Partial<IngestionTabModel> | undefined
	dataPlatform?: Partial<DataPlatformTabModel> | undefined
	sso?: Partial<SsoTabModel> | undefined
	agentFeedback?: Partial<AgentFeedbackTabModel> | undefined
}>

/** The page with its Model and tabs entered with `seeds`, not yet provided. */
export const seededSettingsPage = (seeds: SettingsSeeds = {}) =>
	makeSettingsPage(
		{
			general: seededGeneralTab(seeds.general ?? {}),
			members: seededMembersTab(seeds.members ?? {}),
			roles: seededRolesTab(seeds.roles ?? {}),
			domains: seededDomainsTab(seeds.domains ?? {}),
			keys: seededKeysTab(seeds.keys ?? {}),
			mcp: McpTab,
			billing: seededBillingTab(seeds.billing ?? {}),
			auditLog: seededAuditLogTab(seeds.auditLog ?? {}),
			ai: seededAiTab(seeds.ai ?? {}),
			retention: seededRetentionTab(seeds.retention ?? {}),
			setupHealth: seededSetupHealthTab(seeds.setupHealth ?? {}),
			automation: seededAutomationTab(
				seeds.automation ?? {},
				seeds.groupingRules ?? {},
				seeds.errorNotifications ?? {},
			),
			dataSources: seededDataSourcesTab(seeds.dataSources ?? {}),
			ingestion: seededIngestionTab(seeds.ingestion ?? {}),
			dataPlatform: seededDataPlatformTab(seeds.dataPlatform ?? {}),
			sso: seededSsoTab(seeds.sso ?? {}),
			agentFeedback: seededAgentFeedbackTab(seeds.agentFeedback ?? {}),
		},
		SETTINGS_NOW,
		seeds.page,
	)

/** The page on fixture data with the real app requests, for the shell lab. */
export const settingsIslandFixturePage = (answers: SettingsAnswers, seeds: SettingsSeeds = {}) =>
	seededSettingsPage(seeds).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
