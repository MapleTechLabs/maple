/**
 * Datasources only managed Tinybird keeps: Maple's own analytics, with no use in a customer's
 * ClickHouse or Maple Local, so the self-managed DDL emits neither them nor the views into them.
 * Plain names, so the DDL emitter loads no datasource definitions.
 */
export const TINYBIRD_ONLY_DATASOURCES: ReadonlySet<string> = new Set(["org_feature_usage_daily"])
