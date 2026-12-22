/**
 * Migration 0088: `traces.DeploymentEnv`, the environment the resource attributes name, so a filter
 * on it reads one small column instead of the whole attribute map.
 *
 * Only adds a column: nothing is rewritten, and a part from before computes it from the map, so
 * every row reads right but only new parts read faster. `requiredForIngest: false`: ClickHouse
 * computes it and the gateway never names it. Frozen v88 DDL: never re-derive it from a later
 * snapshot.
 */
export const migration_0088_traces_deployment_env = {
	version: 88,
	description: "Add the deployment environment to traces",
	requiredForIngest: false,
	statements: [
		"ALTER TABLE traces ADD COLUMN IF NOT EXISTS DeploymentEnv LowCardinality(String) DEFAULT coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment'])",
	],
} as const
