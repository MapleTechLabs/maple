import { Array as Arr, String as Str } from "effect"
import {
	Actors,
	AdClickErasures,
	AdConversions,
	AiEvaluationRuns,
	AlertDeliveryEvents,
	AlertDeliverySends,
	AlertDestinations,
	AlertLinearIssues,
	AlertRules,
	AwsConnections,
	ChatWorkspaces,
	CliDeviceAuthorizations,
	CloudflareAnalyticsState,
	CloudflareFeatureSettings,
	CloudflareHyperdriveConfigs,
	CloudflareLogpushConnectors,
	CloudflareZoneSettings,
	CloudSecurityFindings,
	CloudSecurityServiceStates,
	CookielessSalts,
	CookielessVisits,
	CostConnections,
	CostSources,
	Dashboards,
	DashboardShares,
	DependencyFindings,
	DependencyScanMatches,
	DependencyScans,
	DevicePolicyFindings,
	DeviceVulnerabilityFindings,
	DigestSubscriptions,
	ErrorIssueEvents,
	ErrorIssues,
	ErrorNotificationDeliveries,
	ExternalDataSources,
	FleetConnections,
	GcpConnectors,
	GcpCostExports,
	GcpResources,
	IngestStorageLedger,
	LinearFeatureSettings,
	OAuthAuthStates,
	OAuthConnections,
	OpenRouterCostConnections,
	OrgBillingLinks,
	OrgClickHouseSettings,
	OrgIngestAttributeMappings,
	OrgIngestKeys,
	OrgIngestRules,
	OrgIngestRuleSettings,
	OrgIngestRuleStats,
	OrgIngestSamplingPolicies,
	OrgOnboardingState,
	OrgOpenRouterKeys,
	OrgRetentionPolicies,
	PlanetscaleConnections,
	PlanetscaleDatabases,
	PlanetscaleEvents,
	PlanetscaleIssueReceipts,
	PlanetscalePollState,
	PrReviews,
	PrReviewSettings,
	RailwayConnections,
	RailwayEnvironments,
	ScrapeTargets,
	SearchConsoleSites,
	SecurityAuditEvents,
	SecurityAuditFindings,
	SecurityAuditOrgReservations,
	SecurityAuditOrgSettings,
	SecurityAuditRunFindings,
	SecurityAuditRuns,
	SecurityAuditTargets,
	SecurityAuditUnits,
	SecurityFindingPolicies,
	SecurityFindingTracking,
	Sources,
	SupabaseConnections,
	SupabaseProjectInsights,
	SupabaseProjects,
	UptimeMonitors,
	VcsCommits,
	VcsInstallations,
	VcsRepositories,
	VcsRepositoryBranches,
	VcsRepositoryPrActivity,
	VercelConnections,
	VercelDeployments,
	VercelProjects,
} from "./tables"

/**
 * Postgres built-in roles a login inherits instead of `postgres`, which owns every table. Both
 * cover tables created by later migrations, so no per-table grant or default privilege is needed.
 */
export const DB_ACCESS_ROLES = {
	/** SELECT on every table, view and sequence. */
	read: ["pg_read_all_data"],
	/** Plus INSERT, UPDATE, DELETE. No DDL, TRUNCATE, ownership or role management. */
	readWrite: ["pg_read_all_data", "pg_write_all_data"],
} as const

export type DbAccess = keyof typeof DB_ACCESS_ROLES

/**
 * The ingest gateway's group role, created by the `ingest_gateway_role` migration. Its login
 * inherits no built-in role and is granted this one by the deploy (`DbRoleMembership`).
 */
export const INGEST_GATEWAY_ROLE = "maple_ingest"

export type TablePrivilege = "SELECT" | "INSERT" | "UPDATE" | "DELETE"

export interface TableGrant {
	readonly table: { readonly name: string }
	readonly privileges: ReadonlyArray<TablePrivilege>
	/** Columns the role may `UPDATE` when it does not hold table-wide `UPDATE`. */
	readonly updateColumns?: ReadonlyArray<string>
}

/**
 * Exactly what the gateway's Postgres store (`PostgresKeyStore`, apps/ingest/src/main.rs) runs.
 * A statement on a table, privilege, or column not listed here is refused.
 */
export const INGEST_GATEWAY_GRANTS: ReadonlyArray<TableGrant> = [
	{ table: OrgIngestKeys, privileges: ["SELECT"] },
	{ table: OrgClickHouseSettings, privileges: ["SELECT"] },
	{ table: OrgIngestSamplingPolicies, privileges: ["SELECT"] },
	{ table: OrgIngestAttributeMappings, privileges: ["SELECT"] },
	{ table: VercelProjects, privileges: ["SELECT"] },
	{ table: OrgIngestRules, privileges: ["SELECT"] },
	{ table: OrgIngestRuleSettings, privileges: ["SELECT"] },
	{ table: OrgBillingLinks, privileges: ["SELECT"] },
	// Read with each key and connector, to stamp rows with how long their source keeps them.
	{ table: OrgRetentionPolicies, privileges: ["SELECT"] },
	// Last used / last rejected on sources, and each connector's health columns (column-scoped UPDATE).
	{
		table: Sources,
		privileges: ["SELECT"],
		updateColumns: ["last_used_at", "last_rejected_at", "last_rejection"],
	},
	{
		table: CloudflareLogpushConnectors,
		privileges: ["SELECT"],
		updateColumns: ["last_received_at", "last_error", "updated_at"],
	},
	{
		table: GcpConnectors,
		privileges: ["SELECT"],
		updateColumns: [
			"last_received_at",
			"last_error",
			"updated_at",
			"applied_logs_enabled",
			"applied_metrics_enabled",
			"setup_reported_at",
		],
	},
	{
		table: AwsConnections,
		privileges: ["SELECT"],
		updateColumns: ["stream_last_received_at", "stream_last_error"],
	},
	// The hourly upsert (`ON CONFLICT ... DO UPDATE` reads the row it adds to). No serial column.
	{ table: OrgIngestRuleStats, privileges: ["SELECT", "INSERT", "UPDATE"] },
	// The same upsert for the bytes each day keeps, which storage is billed from.
	{ table: IngestStorageLedger, privileges: ["SELECT", "INSERT", "UPDATE"] },
	// Cookieless visitors: the gateway mints the day's salt, claims visits, and deletes both once stale.
	{ table: CookielessSalts, privileges: ["SELECT", "INSERT", "DELETE"] },
	{ table: CookielessVisits, privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
]

/**
 * The pollers Worker's group role, created by the `pollers_role` migration. Granted to its login only
 * where `MAPLE_POLLERS_DB_SCOPED_ROLE` is on (docs/infra.md).
 */
export const POLLERS_ROLE = "maple_pollers"

const grantEach = (
	privileges: ReadonlyArray<TablePrivilege>,
	tables: ReadonlyArray<TableGrant["table"]>,
): ReadonlyArray<TableGrant> => Arr.map(tables, (table) => ({ table, privileges }))

/**
 * What the modules the pollers Worker loads run, table by table. `apps/pollers/src/db-access.test.ts`
 * derives the same list from the code and fails on a table or privilege missing here. A row lock and
 * an upsert's update branch need UPDATE.
 */
export const POLLERS_GRANTS: ReadonlyArray<TableGrant> = [
	...grantEach(
		["SELECT"],
		[
			AlertDeliveryEvents,
			AlertRules,
			Dashboards,
			ErrorNotificationDeliveries,
			GcpCostExports,
			OrgBillingLinks,
		],
	),
	...grantEach(
		["SELECT", "INSERT"],
		[
			AdClickErasures,
			ErrorIssueEvents,
			PlanetscaleEvents,
			PlanetscaleIssueReceipts,
			SecurityAuditEvents,
			SecurityAuditTargets,
		],
	),
	...grantEach(
		["SELECT", "UPDATE"],
		[
			AlertDestinations,
			ChatWorkspaces,
			CliDeviceAuthorizations,
			CloudflareLogpushConnectors,
			DashboardShares,
			ExternalDataSources,
			FleetConnections,
			OpenRouterCostConnections,
			OrgClickHouseSettings,
			OrgOpenRouterKeys,
			PlanetscaleConnections,
			PrReviews,
			UptimeMonitors,
		],
	),
	...grantEach(
		["SELECT", "INSERT", "DELETE"],
		[
			AdConversions,
			AlertDeliverySends,
			DependencyScanMatches,
			OAuthAuthStates,
			SecurityAuditRunFindings,
			SecurityAuditUnits,
		],
	),
	...grantEach(
		["SELECT", "INSERT", "UPDATE"],
		[
			Actors,
			AiEvaluationRuns,
			AlertLinearIssues,
			CloudflareAnalyticsState,
			CloudflareFeatureSettings,
			CloudflareHyperdriveConfigs,
			CloudflareZoneSettings,
			DependencyFindings,
			DependencyScans,
			DigestSubscriptions,
			ErrorIssues,
			LinearFeatureSettings,
			OrgIngestKeys,
			OrgOnboardingState,
			OrgRetentionPolicies,
			PlanetscaleDatabases,
			PlanetscalePollState,
			PrReviewSettings,
			SecurityAuditOrgReservations,
			SecurityAuditOrgSettings,
			SecurityAuditRuns,
			SecurityFindingPolicies,
			SecurityFindingTracking,
			SupabaseProjectInsights,
		],
	),
	...grantEach(["SELECT", "UPDATE", "DELETE"], [SearchConsoleSites]),
	...grantEach(
		["SELECT", "INSERT", "UPDATE", "DELETE"],
		[
			AwsConnections,
			CloudSecurityFindings,
			CloudSecurityServiceStates,
			CostConnections,
			CostSources,
			DevicePolicyFindings,
			DeviceVulnerabilityFindings,
			GcpConnectors,
			GcpResources,
			OAuthConnections,
			RailwayConnections,
			RailwayEnvironments,
			ScrapeTargets,
			SecurityAuditFindings,
			Sources,
			SupabaseConnections,
			SupabaseProjects,
			VcsCommits,
			VcsInstallations,
			VcsRepositories,
			VcsRepositoryBranches,
			VcsRepositoryPrActivity,
			VercelConnections,
			VercelDeployments,
			VercelProjects,
		],
	),
]

const sqlLiteral = (value: string) => `'${Str.replaceAll("'", "''")(value)}'`

/**
 * Run by the deploy as a short-lived admin login, after `login` exists and before its
 * service uses it. `login` is the connection username; a hosted branch may suffix it (`<role>.<branch>`),
 * so the role is looked up in the catalog. Membership needs `postgres`'s ADMIN OPTION on the
 * group role, which a member does not inherit, hence the SET ROLE. Fails when the login still
 * reaches every table.
 */
export const roleMembershipSql = (groupRole: string, login: string): string => `DO $$
DECLARE
	target text;
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${sqlLiteral(groupRole)}) THEN
		RAISE EXCEPTION 'role % is missing: its migration has not run', ${sqlLiteral(groupRole)};
	END IF;
	SELECT rolname INTO target FROM pg_roles
	WHERE rolname IN (${sqlLiteral(login)}, split_part(${sqlLiteral(login)}, '.', 1))
	ORDER BY rolname = ${sqlLiteral(login)} DESC
	LIMIT 1;
	IF target IS NULL THEN
		RAISE EXCEPTION 'no role for login %', ${sqlLiteral(login)};
	END IF;
	IF pg_has_role(target, 'pg_read_all_data', 'MEMBER') OR pg_has_role(target, 'pg_write_all_data', 'MEMBER') THEN
		RAISE EXCEPTION 'login % still inherits pg_read_all_data or pg_write_all_data', target;
	END IF;
	IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
		AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
		SET ROLE postgres;
	END IF;
	EXECUTE format('GRANT %I TO %I', ${sqlLiteral(groupRole)}, target);
	RESET ROLE;
END $$`
