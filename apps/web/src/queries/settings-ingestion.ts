// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Ingestion tab's reads: the last hour's services (the connection check), the ingest key pair,
 * the ingest rules with their 24h stats and suggestions, and the attribute keys the mapping dialog offers.
 */
import { Query } from "effect/ui"
import { IngestMappingSourceContext } from "@maple/domain/http"
import { V2IngestRule, V2IngestRuleStats, V2IngestRuleSuggestions } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { collectV2Pages } from "@maple/web-data/lib/v2-pagination"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { getResourceAttributeKeys, getSpanAttributeKeys } from "@maple/web-data/warehouse/traces"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import { retrieveSetupKeys } from "../data/ingest-keys"
import { resolveWindow } from "../data/time-range"
import { hourWindow } from "../pages/settings/ingest-rule/impact"
import { MapleApiV2Client } from "../platform/api-clients"
import { warehouseRead } from "./warehouse"

/** `ServiceOverview` reduced to what the connection check reads. */
export const OverviewRow = Schema.Struct({ serviceName: Schema.String, spanCount: Schema.Number })
export type OverviewRow = typeof OverviewRow.Type

/** The poll reads the overview again. */
export const IngestOverviewTag = Query.Tag("ingestOverview")
/** A roll answers with a new pair: the keys read again. */
export const IngestKeysTag = Query.Tag("ingestKeys")
/** A toggle, move or delete: the rules read again. */
export const IngestRulesTag = Query.Tag("ingestRules")
/** Retry reads the rules, their stats and the suggestions again. */
export const IngestRulesRetryTag = Query.Tag("ingestRulesRetry")

/** The last hour's services, snapped like every page's time range; a pinned namespace narrows it. */
export class ReadIngestOverview extends Query.Service<ReadIngestOverview>()("maple/ReadIngestOverview", {
	args: {
		orgId: Schema.String,
		timeZone: Schema.String,
		pinnedNamespace: Schema.NullOr(Schema.String),
	},
	success: Schema.Array(OverviewRow),
	error: LoadFailure,
	staleTime: "0 seconds",
	tags: [IngestOverviewTag],
}) {
	static readonly layer = this.toLayer(({ timeZone, pinnedNamespace }) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const window = resolveWindow({ preset: "1h", snap: true, timeZone }, now)
			const range = { startTime: window.startTime, endTime: window.endTime }
			const response = yield* warehouseRead(
				getServiceOverview({
					data: pinnedNamespace === null ? range : { ...range, namespaces: [pinnedNamespace] },
				}),
			)
			return Arr.map(response.data, (row) => ({
				serviceName: String(row.serviceName),
				spanCount: row.spanCount ?? 0,
			}))
		}),
	)
}

/** Both keys for engineers/admins; public key alone (`private_key: null`) for members. */
export const IngestKeyPair = Schema.Struct({
	public_key: Schema.String,
	private_key: Schema.NullOr(Schema.String),
})
export type IngestKeyPair = typeof IngestKeyPair.Type

export class ReadIngestKeys extends Query.Service<ReadIngestKeys>()("maple/ReadIngestKeys", {
	args: { orgId: Schema.String },
	success: IngestKeyPair,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [IngestKeysTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<Effect.Services<typeof retrieveSetupKeys>>(),
			(context) => () =>
				retrieveSetupKeys.pipe(
					Effect.mapBoth({
						onSuccess: (keys) => ({ public_key: keys.publicKey, private_key: keys.privateKey }),
						onFailure: toLoadFailure,
					}),
					Effect.provideContext(context),
				),
		),
	)
}

const PAGE_LIMIT = 100

/** Every rule, in the order they run. */
export class ListIngestRules extends Query.Service<ListIngestRules>()("maple/ListIngestRules", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2IngestRule),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [IngestRulesTag, IngestRulesRetryTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				collectV2Pages((cursor) =>
					client.ingestRules.list({
						query: cursor === undefined ? { limit: PAGE_LIMIT } : { limit: PAGE_LIMIT, cursor },
					}),
				).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** The last 24 whole UTC hours, the current one included; a failure only blanks the column. */
export class ReadIngestRuleStats extends Query.Service<ReadIngestRuleStats>()("maple/ReadIngestRuleStats", {
	args: { orgId: Schema.String },
	success: V2IngestRuleStats,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [IngestRulesRetryTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				Effect.flatMap(Clock.currentTimeMillis, (now) =>
					client.ingestRules.stats({ query: hourWindow(now, 24) }),
				).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Rules the last 24 hours of stored logs and spans suggest; a failure only hides them. */
export class ReadIngestRuleSuggestions extends Query.Service<ReadIngestRuleSuggestions>()(
	"maple/ReadIngestRuleSuggestions",
	{
		args: { orgId: Schema.String },
		success: V2IngestRuleSuggestions,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [IngestRulesRetryTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () => Effect.mapError(client.ingestRules.suggestions(), toLoadFailure),
		),
	)
}

/** The span or resource attribute keys seen lately, offered as the mapping dialog's suggestions. */
export class ReadMappingAttributeKeys extends Query.Service<ReadMappingAttributeKeys>()(
	"maple/ReadMappingAttributeKeys",
	{
		args: { orgId: Schema.String, scope: IngestMappingSourceContext },
		success: Schema.Array(Schema.String),
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ scope }) =>
		warehouseRead(
			Effect.map(
				scope === "span"
					? getSpanAttributeKeys({ data: {} })
					: getResourceAttributeKeys({ data: {} }),
				(response) => Arr.map(response.data, (row) => row.attributeKey),
			),
		),
	)
}
