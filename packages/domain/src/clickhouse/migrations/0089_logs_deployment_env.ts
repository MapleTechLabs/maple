/**
 * Migration 0089: `logs.DeploymentEnv`, what 0088 added to `traces`: a filter on the environment
 * reads one small column instead of the whole resource map.
 *
 * Only adds a column: nothing is rewritten, and a part from before computes it from the map, so
 * every row reads right but only new parts read faster. `requiredForIngest: false`: ClickHouse
 * computes it and the gateway never names it. Frozen v89 DDL: never re-derive it from a later
 * snapshot.
 */
export const migration_0089_logs_deployment_env = {
	version: 89,
	description: "Add the deployment environment to logs",
	requiredForIngest: false,
	statements: [
		"ALTER TABLE logs ADD COLUMN IF NOT EXISTS DeploymentEnv LowCardinality(String) DEFAULT coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment'])",
	],
} as const
