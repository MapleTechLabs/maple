// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Cloudflare's card state, messages, reads and writes, as `page/infra-integrations/cloudflare/integration/cloudflare`:
 * the zone board, "Manage zones", the feature switches, the prime after a connect and the 30 s
 * re-reads while a fresh connection settles.
 */
import { FlowSpec } from "../../sources/connect/flow"
import { Command, Query, UiSchema } from "@effect/ui"
import {
	CloudflareFeatureSettingsRequest,
	CloudflareFeatureSwitches,
	CloudflareUsageResponse,
	CloudflareZoneSettingsRequest,
	CloudflareZoneWatchSetting,
} from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import {
	CloudflareFeatureFlag,
	ZoneChoice,
	ZoneSortKey,
} from "../../../../page/infra-integrations/cloudflare/integration/cloudflare"
import { FeatureSwitchesModel, initFeatureSwitches } from "../../../../page/integrations/feature-switches"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { LoadChartRuntime } from "../../../queries/chart-env"
import { CloudflareStatus } from "../../../queries/integrations"

export const CloudflareCardModel = Schema.Struct({
	/** Whether this attempt's prime already ran against a live grant. */
	isPrimed: Schema.Boolean,
	isPriming: Schema.Boolean,
	/** The zone board: name search, one status chip (its roving index), sort. */
	zoneSearch: Schema.String,
	zoneFilter: Schema.String,
	zoneFilterIndex: Schema.Number,
	zoneSort: Schema.Struct({ key: ZoneSortKey, dir: Schema.Literals(["asc", "desc"]) }),
	/** The Workers card's "View all". */
	workersExpanded: Schema.Boolean,
	/** "Manage zones": open, its per-account draft and name filter, and the save. */
	isZonesOpen: Schema.Boolean,
	zoneDraft: Schema.Array(ZoneChoice),
	zoneDraftSearch: Schema.String,
	isSavingZones: Schema.Boolean,
	zoneSaveError: Schema.NullOr(Schema.String),
	/** The feature switches: each toggle saves at once. */
	features: FeatureSwitchesModel(CloudflareFeatureSwitches),
	/** The card's clock once a settling tick read one; null follows the page's. */
	clockMs: Schema.NullOr(Schema.Number),
	/** The page's connects, attempts and closed popups already answered. */
	seenConnects: Schema.Number,
	seenAttempt: Schema.Number,
	seenClosed: Schema.Number,
	/** Whether the last status read was connected; null before the first. */
	wasConnected: Schema.NullOr(Schema.Boolean),
})
export type CloudflareCardModel = typeof CloudflareCardModel.Type

export const initCloudflareCard = (
	seen: Readonly<{ connects?: number; attempt?: number; closed?: number }> = {},
): CloudflareCardModel => ({
	isPrimed: false,
	isPriming: false,
	zoneSearch: "",
	zoneFilter: "all",
	zoneFilterIndex: 0,
	zoneSort: { key: "requests", dir: "desc" },
	workersExpanded: false,
	isZonesOpen: false,
	zoneDraft: [],
	zoneDraftSearch: "",
	isSavingZones: false,
	zoneSaveError: null,
	features: initFeatureSwitches,
	clockMs: null,
	seenConnects: seen.connects ?? 0,
	seenAttempt: seen.attempt ?? 0,
	seenClosed: seen.closed ?? 0,
	wasConnected: null,
})

const Failure = Schema.NullOr(LoadFailure)

export const CloudflareCardMessage = UiSchema.TaggedEnum({
	ClickedZoneFilter: { value: Schema.String, index: Schema.Number },
	ArrowedZoneFilter: { index: Schema.Number },
	CompletedFocusZoneFilter: {},
	ChangedZoneSearch: { value: Schema.String },
	ClickedZoneSort: { key: ZoneSortKey },
	ClickedWorkersExpand: {},
	ClickedManageZones: {},
	ClosedZones: {},
	ToggledManagedZone: { accountId: Schema.String, zoneId: Schema.String },
	ToggledWatchNewZones: { accountId: Schema.String },
	/** "Select all" / "Select none" over the account's zones the name filter shows. */
	ClickedSetAccountZones: { accountId: Schema.String, watched: Schema.Boolean },
	ChangedManagedZoneSearch: { value: Schema.String },
	SubmittedZoneSettings: {},
	CompletedZones: { failure: Failure },
	ToggledFeature: { flag: CloudflareFeatureFlag },
	CompletedFeatures: { failure: Failure },
	CompletedPrime: { isConnected: Schema.Boolean, isOk: Schema.Boolean },
	/** Every 30 s while a fresh connection settles. */
	TickedIngest: { nowMs: Schema.Number },
	/** The page started a popup attempt for Cloudflare. */
	StartedAttempt: { attempt: Schema.Number },
	/** The attempt's popup closed. */
	ClosedPopup: { attempt: Schema.Number },
	/** The page saw a new connect (direct or relayed). */
	Connected: { version: Schema.Number },
	/** The status read answered connected or not. */
	ReadConnection: { isConnected: Schema.Boolean },
	SparklineEvent: {},
	ClickedConnect: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
	/** `/sources/new`: where the flow stands, reported each time it changes. */
	ReportedFlow: { spec: FlowSpec },
})
export type CloudflareCardMessage = typeof CloudflareCardMessage.Type

/** The warehouse's last 24 hours of Cloudflare ingest, per zone and Worker. */
export class CloudflareUsage extends Query.Service<CloudflareUsage>()("maple/IntegrationsCloudflareUsage", {
	args: { orgId: Schema.String },
	success: CloudflareUsageResponse,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () => client.integrations.cloudflareUsage().pipe(Effect.mapError(toLoadFailure))
		}),
	)
}

/** Re-reads the usage (a disconnect, a closed popup, a settling tick). */
export class RefreshCloudflareUsage extends Command.Service<RefreshCloudflareUsage>()(
	"integrations/RefreshCloudflareUsage",
	{ args: {}, invalidates: () => [CloudflareUsage] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/**
 * `cloudflarePrime`: discovery and a first poll now instead of on the next cron tick. Never fails:
 * a failure answers `isOk: false`; either way the status and usage re-read.
 */
export class PrimeCloudflare extends Command.Service<PrimeCloudflare>()("integrations/PrimeCloudflare", {
	args: {},
	success: Schema.Struct({ isConnected: Schema.Boolean, isOk: Schema.Boolean }),
	invalidates: () => [CloudflareStatus, CloudflareUsage],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () =>
				client.integrations.cloudflarePrime().pipe(
					Effect.match({
						onFailure: () => ({ isConnected: false, isOk: false }),
						onSuccess: (response) => ({ isConnected: response.connected, isOk: true }),
					}),
				)
		}),
	)
}

/** `cloudflareZoneSettings`, one PUT per changed account, in order; the first failure stops the rest. */
export class SaveCloudflareZones extends Command.Service<SaveCloudflareZones>()(
	"integrations/SaveCloudflareZones",
	{
		args: { accounts: Schema.Array(ZoneChoice) },
		error: LoadFailure,
		invalidates: () => [CloudflareStatus, CloudflareUsage],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ accounts }) =>
				Effect.forEach(
					accounts,
					(account) =>
						client.integrations.cloudflareZoneSettings({
							payload: new CloudflareZoneSettingsRequest({
								accountId: account.accountId,
								watchNewZones: account.watchNewZones,
								zones: Arr.map(
									account.zones,
									(zone) =>
										new CloudflareZoneWatchSetting({
											zoneId: zone.id,
											watched: zone.watched,
										}),
								),
							}),
						}),
					{ discard: true },
				).pipe(Effect.mapError(toLoadFailure))
		}),
	)
}

/** `cloudflareFeatures` with only the toggled switch, so a stale tab never rewrites the others. */
export class SaveCloudflareFeatures extends Command.Service<SaveCloudflareFeatures>()(
	"integrations/SaveCloudflareFeatures",
	{
		args: { flag: CloudflareFeatureFlag, enabled: Schema.Boolean },
		error: LoadFailure,
		invalidates: () => [CloudflareStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ flag, enabled }) =>
				client.integrations
					.cloudflareFeatures({
						payload: new CloudflareFeatureSettingsRequest({ [flag]: enabled }),
					})
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** Every layer Cloudflare's card needs beyond the hub's. */
export const cloudflareCardLayers = [
	CloudflareUsage.layer,
	RefreshCloudflareUsage.layer,
	PrimeCloudflare.layer,
	SaveCloudflareZones.layer,
	SaveCloudflareFeatures.layer,
	LoadChartRuntime.layer,
] as const
