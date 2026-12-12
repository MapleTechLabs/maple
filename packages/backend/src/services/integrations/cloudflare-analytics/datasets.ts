// BOUNDARY-FILE: Each dataset decodes its GraphQL node before mapping it to metric rows.
import { IntegrationsPersistenceError, type OrgId } from "@maple/domain/http"
import { type CloudflareAnalyticsStateRow as StoredStateRow } from "@maple/db/tables"
import { Array as Arr, Effect, Option } from "effect"
import {
	mapDnsGroups,
	mapDurableObjectsGroups,
	mapFirewallGroups,
	mapHttpDimensionGroups,
	mapHttpGroups,
	mapHttpPathGroups,
	mapQueueBacklogGroups,
	mapQueueConsumersGroups,
	mapWorkersGroups,
	type CloudflareMetricRows,
} from "./mapping"
import {
	decodeDnsZoneNode,
	decodeDurableObjectsAccountNode,
	decodeFirewallZoneNode,
	decodeHttpDimensionsZoneNode,
	decodeHttpPathsZoneNode,
	decodeHttpZoneNode,
	decodeQueueBacklogAccountNode,
	decodeQueueConsumersAccountNode,
	decodeWorkersAccountNode,
	DNS_DATASET,
	dnsSelection,
	DO_DATASET,
	durableObjectsSelection,
	FIREWALL_DATASET,
	firewallSelection,
	HTTP_DATASET,
	HTTP_DIMENSIONS_DATASET,
	HTTP_PATHS_DATASET,
	httpDimensionsSelection,
	httpPathsSelection,
	httpSelection,
	QUEUE_BACKLOG_DATASET,
	QUEUE_CONSUMERS_DATASET,
	queueBacklogSelection,
	queueConsumersSelection,
	WORKERS_DATASET,
	workersSelection,
	type DatasetSettingsContract,
	type SettingsResponseContract,
} from "./queries"

/** The poller mirrors its writes onto the rows it loaded, so it holds them mutable. */
export type CloudflareAnalyticsStateRow = { -readonly [K in keyof StoredStateRow]: StoredStateRow[K] }
/** Context for mapping one zone/account node's decoded groups to metric rows. */
interface DatasetMapTarget {
	readonly orgId: OrgId
	readonly accountId: string
	/** The state row the node belongs to (zone datasets: that zone's row; account: the anchor row). */
	readonly row: CloudflareAnalyticsStateRow
	/** Live Worker script names (REST enumeration); null when unavailable → no filtering. */
	readonly liveScripts: ReadonlySet<string> | null
}

export interface DatasetDef {
	readonly id: string
	readonly scope: "zone" | "account"
	/** Lowercased needles identifying this dataset's quantile fields in GraphQL error text. */
	readonly quantileNeedles: ReadonlyArray<string>
	/** Needle for the settings `availableFields` probe (see {@link quantilesFromAvailableFields}). */
	readonly availableFieldsNeedle: string
	/**
	 * Aliases this dataset's selections use inside the shared `zones`/`accounts` node. Used to
	 * attribute a GraphQL error `path` back to the owning dataset in a batched document.
	 */
	readonly aliases: ReadonlyArray<string>
	/** Selection fragment(s) rendered inside the shared zone/account node of a batched document. */
	readonly selection: (options: { readonly withQuantiles: boolean }) => string
	/** Decode this dataset's aliases out of one zone/account node and map them to metric rows. */
	readonly mapNode: (
		node: unknown,
		target: DatasetMapTarget,
	) => Effect.Effect<CloudflareMetricRows, IntegrationsPersistenceError>
	/**
	 * Extract this dataset's settings node from a decoded settings response; `undefined` → the
	 * response carried nothing for this row (its cached settings stay untouched).
	 */
	readonly settingsNode: (
		decoded: SettingsResponseContract,
		row: CloudflareAnalyticsStateRow,
	) => DatasetSettingsContract | null | undefined
}

export const decodeError = (dataset: string) =>
	new IntegrationsPersistenceError({
		message: `Cloudflare GraphQL ${dataset} analytics response had an unexpected shape`,
	})

/**
 * Zone HTTP settings are the same node for every `httpRequestsAdaptiveGroups`-backed dataset, so
 * the path/dimension datasets ride the existing `settingsQuery` unchanged.
 */
const httpZoneSettingsNode = (
	decoded: SettingsResponseContract,
	row: CloudflareAnalyticsStateRow,
): DatasetSettingsContract | null | undefined => {
	return Option.match(
		Arr.findFirst(decoded.viewer.zones ?? [], (entry) => entry.zoneTag === row.zoneId),
		{ onNone: () => undefined, onSome: (zone) => zone.settings?.httpRequestsAdaptiveGroups ?? null },
	)
}

const httpDataset: DatasetDef = {
	id: HTTP_DATASET,
	scope: "zone",
	quantileNeedles: ["edgetimetofirstbytems", "quantiles"],
	availableFieldsNeedle: "edgetimetofirstbytems",
	aliases: ["groups", "latency"],
	selection: httpSelection,
	mapNode: (node, target) =>
		decodeHttpZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("HTTP"),
				onSuccess: (decoded) =>
					mapHttpGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.groups ?? [],
						latency: decoded.latency ?? [],
					}),
			}),
		),
	settingsNode: httpZoneSettingsNode,
}

/**
 * Paths get their own DatasetDef rather than two more aliases on {@link httpDataset} because
 * `partForError` attributes GraphQL errors to a dataset *by alias*: a plan that gates
 * `clientRequestPath` would otherwise disable requests, bytes, visits and latency along with it.
 * Its own entry costs one state row per zone and isolates that failure.
 *
 * The empty `availableFieldsNeedle` keeps `quantilesAvailable` true, so this dataset batches into
 * the same zone document as `http_requests` — zero extra GraphQL calls in steady state.
 */
const httpPathsDataset: DatasetDef = {
	id: HTTP_PATHS_DATASET,
	scope: "zone",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["paths", "pathErrors"],
	selection: httpPathsSelection,
	mapNode: (node, target) =>
		decodeHttpPathsZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("HTTP paths"),
				onSuccess: (decoded) =>
					mapHttpPathGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.paths ?? [],
						errors: decoded.pathErrors ?? [],
					}),
			}),
		),
	settingsNode: httpZoneSettingsNode,
}

/** Country + client (method/protocol/device) breakdowns; same isolation argument as paths. */
const httpDimensionsDataset: DatasetDef = {
	id: HTTP_DIMENSIONS_DATASET,
	scope: "zone",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["countryAgg", "clientAgg"],
	selection: httpDimensionsSelection,
	mapNode: (node, target) =>
		decodeHttpDimensionsZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("HTTP dimensions"),
				onSuccess: (decoded) =>
					mapHttpDimensionGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						countries: decoded.countryAgg ?? [],
						clients: decoded.clientAgg ?? [],
					}),
			}),
		),
	settingsNode: httpZoneSettingsNode,
}

const workersDataset: DatasetDef = {
	id: WORKERS_DATASET,
	scope: "account",
	quantileNeedles: ["cputime", "quantiles"],
	availableFieldsNeedle: "cputime",
	aliases: ["invocations"],
	selection: workersSelection,
	mapNode: (node, target) =>
		decodeWorkersAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("workers"),
				onSuccess: (decoded) =>
					mapWorkersGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.invocations ?? [],
						liveScripts: target.liveScripts,
					}),
			}),
		),
	settingsNode: (decoded) => decoded.viewer.accounts?.[0]?.settings?.workersInvocationsAdaptive ?? null,
}

const firewallDataset: DatasetDef = {
	id: FIREWALL_DATASET,
	scope: "zone",
	quantileNeedles: [],
	// No quantile fields exist on this dataset; the empty needle keeps `quantilesAvailable` true
	// so its rows batch into the same document group as the HTTP rows.
	availableFieldsNeedle: "",
	aliases: ["firewall"],
	selection: firewallSelection,
	mapNode: (node, target) =>
		decodeFirewallZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("firewall"),
				onSuccess: (decoded) =>
					mapFirewallGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.firewall ?? [],
					}),
			}),
		),
	settingsNode: (decoded, row) => {
		return Option.match(
			Arr.findFirst(decoded.viewer.zones ?? [], (entry) => entry.zoneTag === row.zoneId),
			{
				onNone: () => undefined,
				onSome: (zone) => zone.settings?.firewallEventsAdaptiveGroups ?? null,
			},
		)
	},
}

const dnsDataset: DatasetDef = {
	id: DNS_DATASET,
	scope: "zone",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["dns"],
	selection: dnsSelection,
	mapNode: (node, target) =>
		decodeDnsZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("DNS"),
				onSuccess: (decoded) =>
					mapDnsGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.dns ?? [],
					}),
			}),
		),
	settingsNode: (decoded, row) => {
		return Option.match(
			Arr.findFirst(decoded.viewer.zones ?? [], (entry) => entry.zoneTag === row.zoneId),
			{ onNone: () => undefined, onSome: (zone) => zone.settings?.dnsAnalyticsAdaptiveGroups ?? null },
		)
	},
}

const queueBacklogDataset: DatasetDef = {
	id: QUEUE_BACKLOG_DATASET,
	scope: "account",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["queueBacklog"],
	selection: queueBacklogSelection,
	mapNode: (node, target) =>
		decodeQueueBacklogAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("queue backlog"),
				onSuccess: (decoded) =>
					mapQueueBacklogGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.queueBacklog ?? [],
					}),
			}),
		),
	settingsNode: (decoded) => decoded.viewer.accounts?.[0]?.settings?.queueBacklogAdaptiveGroups ?? null,
}

const queueConsumersDataset: DatasetDef = {
	id: QUEUE_CONSUMERS_DATASET,
	scope: "account",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["queueConsumers"],
	selection: queueConsumersSelection,
	mapNode: (node, target) =>
		decodeQueueConsumersAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("queue consumers"),
				onSuccess: (decoded) =>
					mapQueueConsumersGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.queueConsumers ?? [],
					}),
			}),
		),
	settingsNode: (decoded) =>
		decoded.viewer.accounts?.[0]?.settings?.queueConsumerMetricsAdaptiveGroups ?? null,
}

const durableObjectsDataset: DatasetDef = {
	id: DO_DATASET,
	scope: "account",
	quantileNeedles: ["walltime"],
	availableFieldsNeedle: "walltime",
	aliases: ["durableObjects"],
	selection: durableObjectsSelection,
	mapNode: (node, target) =>
		decodeDurableObjectsAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("durable objects"),
				onSuccess: (decoded) =>
					mapDurableObjectsGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.durableObjects ?? [],
						liveScripts: target.liveScripts,
					}),
			}),
		),
	settingsNode: (decoded) =>
		decoded.viewer.accounts?.[0]?.settings?.durableObjectsInvocationsAdaptiveGroups ?? null,
}

const DATASETS: ReadonlyArray<DatasetDef> = [
	httpDataset,
	httpPathsDataset,
	httpDimensionsDataset,
	firewallDataset,
	dnsDataset,
	workersDataset,
	queueBacklogDataset,
	queueConsumersDataset,
	durableObjectsDataset,
]
export const DATASET_BY_ID = new Map(Arr.map(DATASETS, (dataset) => [dataset.id, dataset]))
export const ZONE_DATASETS = Arr.filter(DATASETS, (dataset) => dataset.scope === "zone")
export const ACCOUNT_DATASETS = Arr.filter(DATASETS, (dataset) => dataset.scope === "account")
