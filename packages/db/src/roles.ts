import { Array as Arr, String as Str } from "effect"
import {
	AlertFlows,
	AlertRules,
	ApiKeys,
	AwsConnections,
	ChatWorkspaces,
	CookielessSalts,
	CookielessVisits,
	CloudflareLogpushConnectors,
	CostSources,
	DashboardShares,
	Dashboards,
	ErrorIssuePullRequests,
	EscalationChains,
	GcpConnectors,
	IngestStorageLedger,
	Investigations,
	IssueEscalations,
	McpOAuthRefreshTokens,
	MobileDevices,
	OnCallSchedules,
	OrgBillingLinks,
	OrgClickHouseSettings,
	OrgIngestAttributeMappings,
	OrgIngestKeys,
	OrgIngestRuleSettings,
	OrgIngestRuleStats,
	OrgIngestRules,
	OrgIngestSamplingPolicies,
	OrgRetentionPolicies,
	PrReviews,
	ScrapeTargets,
	SecurityAuditTargets,
	Slos,
	Sources,
	StatusPages,
	UptimeMonitors,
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
 * inherits no built-in role and is granted this one by the deploy (`IngestRoleMembership`).
 */
export const INGEST_GATEWAY_ROLE = "maple_ingest"

export type TablePrivilege = "SELECT" | "INSERT" | "UPDATE" | "DELETE"

export interface IngestGatewayTableGrant {
	readonly table: { readonly name: string }
	readonly privileges: ReadonlyArray<TablePrivilege>
	/** Columns the gateway may `UPDATE` when it does not hold table-wide `UPDATE`. */
	readonly updateColumns?: ReadonlyArray<string>
}

/**
 * Exactly what the gateway's Postgres store (`PostgresKeyStore`, apps/ingest/src/main.rs) runs.
 * A statement on a table, privilege, or column not listed here is refused.
 */
export const INGEST_GATEWAY_GRANTS: ReadonlyArray<IngestGatewayTableGrant> = [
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
 * The internal dashboard collector's group role, created by the `internal_stats_role` migration.
 * Its login (`db-internal-role`) inherits no built-in role and is granted this one by the deploy.
 */
export const INTERNAL_STATS_ROLE = "maple_internal_stats"

/** The only columns the collector reads, on every table it counts. */
export const INTERNAL_STATS_COLUMNS = ["org_id", "created_at"] as const

/**
 * The tables the collector counts rows in (`pg(...)` bindings, apps/internal/src/collector/catalog.ts).
 * The role holds column-level `SELECT (org_id, created_at)` on each and nothing on any other table.
 */
export const INTERNAL_STATS_TABLES: ReadonlyArray<{ readonly name: string }> = [
	Dashboards,
	AlertRules,
	Investigations,
	PrReviews,
	McpOAuthRefreshTokens,
	ApiKeys,
	UptimeMonitors,
	StatusPages,
	IssueEscalations,
	SecurityAuditTargets,
	ScrapeTargets,
	MobileDevices,
	ChatWorkspaces,
	DashboardShares,
	OrgIngestRules,
	OrgIngestSamplingPolicies,
	OrgClickHouseSettings,
	ErrorIssuePullRequests,
	Slos,
	OnCallSchedules,
	EscalationChains,
	AlertFlows,
	CostSources,
]

export const INTERNAL_STATS_TABLE_NAMES: ReadonlyArray<string> = Arr.map(
	INTERNAL_STATS_TABLES,
	(table) => table.name,
)

const sqlLiteral = (value: string) => `'${Str.replaceAll("'", "''")(value)}'`

/**
 * Run by the deploy as a short-lived admin login, after `login` exists and before its consumer
 * uses it. `login` is the connection username; a hosted branch may suffix it (`<role>.<branch>`),
 * so the role is looked up in the catalog. Membership needs `postgres`'s ADMIN OPTION on the
 * group role, which a member does not inherit, hence the SET ROLE. Fails when the login still
 * reaches every table.
 */
const roleMembershipSql = (groupRole: string, migration: string, login: string): string => `DO $$
DECLARE
	target text;
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${groupRole}') THEN
		RAISE EXCEPTION 'role ${groupRole} is missing: the ${migration} migration has not run';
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
	EXECUTE format('GRANT %I TO %I', '${groupRole}', target);
	RESET ROLE;
END $$`

export const ingestRoleMembershipSql = (login: string): string =>
	roleMembershipSql(INGEST_GATEWAY_ROLE, "ingest_gateway_role", login)

export const internalStatsRoleMembershipSql = (login: string): string =>
	roleMembershipSql(INTERNAL_STATS_ROLE, "internal_stats_role", login)
