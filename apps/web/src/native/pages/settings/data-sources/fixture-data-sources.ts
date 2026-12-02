/** The Data sources tab's fixtures: a ClickHouse source in error, a healthy Clerk one, and a catalog. */
import { encodePublicId, PublicIdPrefixes, V2DataSource, V2DataSourceCatalog } from "@maple/domain/http/v2"
import { Schema } from "effect"

const SHOP_PUBLIC_ID = encodePublicId(PublicIdPrefixes.dataSource, "6f1c2a4e-8d3b-4c7a-9e21-3b5d7f9a1c2e")
const CLERK_PUBLIC_ID = encodePublicId(PublicIdPrefixes.dataSource, "0b7e4c1a-2f3d-4e5a-8b6c-7d8e9f0a1b2c")

const SHOP = {
	id: SHOP_PUBLIC_ID,
	object: "data_source",
	name: "shop-prod",
	kind: "clickhouse",
	query_language: "sql:clickhouse",
	description: "Production storefront database",
	environment: "production",
	tags: ["shop"],
	agent_access: true,
	agent_pii: false,
	supports_pii_redaction: false,
	connection: { type: "clickhouse", url: "https://ch.example.com:8443", user: "reader", database: "shop" },
	has_secret: true,
	secret_hint: "9f2c",
	status: "error",
	last_checked_at: "2026-11-19T12:00:00.000Z",
	last_error: "connection refused",
	catalog_refreshed_at: "2026-11-19T12:00:00.000Z",
	catalog_error: null,
	catalog_entry_count: 2,
	created_at: "2026-11-08T12:00:00.000Z",
	updated_at: "2026-11-08T12:00:00.000Z",
}

export const shopSource = () => Schema.decodeUnknownSync(V2DataSource)(SHOP)

export const clerkSource = () =>
	Schema.decodeUnknownSync(V2DataSource)({
		...SHOP,
		id: CLERK_PUBLIC_ID,
		name: "clerk-dev",
		kind: "clerk",
		query_language: "resource",
		description: "Clerk development users",
		environment: "development",
		tags: [],
		agent_pii: true,
		supports_pii_redaction: true,
		status: "ok",
		last_error: null,
		connection: { type: "clerk", instance: "development" },
		catalog_entry_count: 0,
	})

export const shopCatalog = () =>
	Schema.decodeUnknownSync(V2DataSourceCatalog)({
		object: "data_source_catalog",
		source_id: SHOP_PUBLIC_ID,
		refreshed_at: "2026-11-19T12:00:00.000Z",
		error: null,
		entries: [
			{
				object: "data_source_catalog_entry",
				name: "shop.payments",
				kind: "table",
				exposed: true,
				note: "One row per charge attempt.",
				row_estimate: 120000,
				time_field: "created_at",
				detected_time_field: "created_at",
				fields: [
					{
						name: "status",
						type: "string",
						native_type: "LowCardinality(String)",
						note: null,
						pii: false,
						sample_values: ["paid", "refunded", "failed"],
					},
					{
						name: "created_at",
						type: "timestamp",
						native_type: "DateTime",
						note: null,
						pii: false,
						sample_values: [],
					},
					{
						name: "email",
						type: "string",
						native_type: "String",
						note: null,
						pii: true,
						sample_values: [],
					},
				],
			},
			{
				object: "data_source_catalog_entry",
				name: "shop.sessions",
				kind: "table",
				exposed: false,
				note: null,
				row_estimate: null,
				time_field: null,
				detected_time_field: null,
				fields: [],
			},
		],
	})

/** The ClickHouse source's id as the app holds it (decoded). */
export const SHOP_ID = shopSource().id
