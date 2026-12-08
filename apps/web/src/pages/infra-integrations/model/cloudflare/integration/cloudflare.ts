import { CloudflareFeatureSwitches, CloudflareUsageResponse } from "@maple/domain/http"
import { Effect, Schema } from "effect"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Dialog from "@maple/views/kit/dialog.helpers"
import * as ToggleGroup from "@maple/views/kit/toggle-group.helpers"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { IntegrationStatuses } from "../../../../../data/integration-statuses"
import { FeatureSwitchesModel } from "../../../../integrations/model/feature-switches"

/** One of the `INTEGRATION_FEATURES.cloudflare` switches, as stored. */
export const CloudflareFeatureFlag = Schema.Literals([
	"httpTrafficEnabled",
	"firewallEnabled",
	"dnsEnabled",
	"workersEnabled",
	"queuesEnabled",
	"durableObjectsEnabled",
])

export type CloudflareFeatureFlag = typeof CloudflareFeatureFlag.Type

/** Every feature on: what an older API that sends no switches means. */
export const ALL_CLOUDFLARE_FEATURES = new CloudflareFeatureSwitches({
	httpTrafficEnabled: true,
	firewallEnabled: true,
	dnsEnabled: true,
	workersEnabled: true,
	queuesEnabled: true,
	durableObjectsEnabled: true,
})

export const ZoneSortKey = Schema.Literals(["name", "status", "requests"])

export type ZoneSortKey = typeof ZoneSortKey.Type

/** The hub's status read for Cloudflare, shared with the sidebar. */
export const CLOUDFLARE_STATUS_READ = {
	name: "LoadIntegrationsCloudflareStatus",
	read: (refresh: boolean) =>
		Effect.flatMap(IntegrationStatuses, (statuses) => statuses.cloudflare({ refresh })),
}

/** One account's zone choice as the "Manage zones" dialog edits it. */
export const ZoneChoice = Schema.Struct({
	accountId: Schema.String,
	accountName: Schema.NullOr(Schema.String),
	watchNewZones: Schema.Boolean,
	zones: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, watched: Schema.Boolean })),
})

export type ZoneChoice = typeof ZoneChoice.Type

export const CloudflareCardModel = Schema.Struct({
	usage: KeyedSchema(CloudflareUsageResponse, LoadFailure),
	/** Whether this attempt's prime already ran against a live grant. */
	isPrimed: Schema.Boolean,
	isPriming: Schema.Boolean,
	/** The zone board: name search, status chips (single-select), sort. */
	zoneSearch: Schema.String,
	zoneFilter: ToggleGroup.Model,
	zoneSort: Schema.Struct({ key: ZoneSortKey, dir: Schema.Literals(["asc", "desc"]) }),
	/** The Workers card's "View all". */
	workersExpanded: Schema.Boolean,
	chartRuntime: ChartRuntime,
	/** "Manage zones": the dialog, its per-account draft and name filter, and the save. */
	zoneDialog: Dialog.Model,
	zoneDraft: Schema.Array(ZoneChoice),
	zoneDraftSearch: Schema.String,
	isSavingZones: Schema.Boolean,
	zoneSaveError: Schema.NullOr(Schema.String),
	/** The feature switches: each toggle saves at once. */
	features: FeatureSwitchesModel(CloudflareFeatureSwitches),
})

export type CloudflareCardModel = typeof CloudflareCardModel.Type
