import {
	CostBreakdownResponse,
	CostBreakdownRow,
	CostBreakdownSortBy,
	CostServiceLinkListResponse,
	CostSourcesResponse,
	CostTimeseriesResponse,
	CostTotalsResponse,
	GcpCostSourceAdded,
	GcpCostSourceRemoved,
	GcpCostStatus,
	GithubCostInstallations,
	GithubCostSourceAdded,
	GithubCostSourceRemoved,
	PlanetScaleCostSourceAdded,
	PlanetScaleCostSourceRemoved,
	PlanetScaleCostStatus,
	VercelCostSourceAdded,
	VercelCostSourceRemoved,
	VercelCostStatus,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { VcsInstallationId } from "@maple/domain/vcs"
import { CostSourceId, GcpConnectorId } from "@maple/primitives"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as Chart from "@maple/views/charts/chart"
import { ChartEnvMessages } from "@maple/views/charts/chart-env"
import { RequestMode } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { TimeWindow } from "../../data/time-range"
import { COST_GROUP_BYS } from "../../route/search"
import { perDimension } from "./derive"
import * as FeatureRequest from "../kit/feature-request"
import * as TimeRangePicker from "../kit/time-range-picker"
import * as LinkDialog from "./link-dialog"
import { CredentialProvider } from "./providers"

/** A read's answer; `key` is what it was requested under, so a stale one is dropped. */
const result = <A, AI>(schema: Schema.Codec<A, AI>) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

const GroupBy = Schema.Literals(COST_GROUP_BYS)

/** The filter rail's values: each dimension's keys by cost, under every filter but its own. */
const FacetRows = Schema.Array(CostBreakdownRow)
export const CostFacets = Schema.Struct(perDimension(() => FacetRows))
export type CostFacets = typeof CostFacets.Type

export const Message = defineMessageUnion({
	CompletedResolveWindow: { window: TimeWindow, nowMs: Schema.Number, mode: RequestMode },
	CompletedLoadSources: result(CostSourcesResponse),
	CompletedLoadTotals: result(CostTotalsResponse),
	CompletedLoadTimeseries: result(CostTimeseriesResponse),
	CompletedLoadBreakdown: result(CostBreakdownResponse),
	CompletedLoadFacets: result(CostFacets),
	/** A rail checkbox: the value joins the dimension's filter, or leaves it. */
	ToggledFacetValue: { dimension: GroupBy, value: Schema.String },
	/** A rail row's Only: the dimension filtered to that value alone. */
	ClickedOnlyFacetValue: { dimension: GroupBy, value: Schema.String },
	GotFilterSectionsMessage: { message: FilterSections.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	/** Any failed read's Try again: asks again for the ones that failed. */
	ClickedRetry: {},
	PickedGroupBy: { groupBy: GroupBy },
	ClickedSort: { sort: CostBreakdownSortBy },
	ClickedRemoveFilter: { dimension: GroupBy, value: Schema.String },
	ClickedClearFilters: {},
	GotTimePickerMessage: { message: TimeRangePicker.Message },
	GotChartMessage: { message: Chart.Message },
	/** `null`: the session could not be read, so the grants are still unknown. */
	CompletedReadGrants: { grants: Schema.NullOr(Schema.Array(Policy.PermissionName)) },
	/** Opens the add-source dialog on the providers. */
	ClickedAddSource: {},
	ChangedProviderSearch: { value: Schema.String },
	/** Picks a provider added by pasting a credential: the dialog moves to its form. */
	PickedProvider: { provider: CredentialProvider },
	/** Turns the dialog to Vercel and reads the org's connection; also the step's Try again. */
	ClickedAddVercel: {},
	CompletedLoadVercelStatus: result(VercelCostStatus),
	ClickedConfirmAddVercel: {},
	CompletedAddVercel: { result: Schema.Result(VercelCostSourceAdded, LoadFailure) },
	/** Turns the dialog to PlanetScale and reads the org's connection; also the step's Try again. */
	ClickedAddPlanetScale: {},
	CompletedLoadPlanetScaleStatus: result(PlanetScaleCostStatus),
	ClickedConfirmAddPlanetScale: {},
	CompletedAddPlanetScale: { result: Schema.Result(PlanetScaleCostSourceAdded, LoadFailure) },
	/** Turns the dialog to Google Cloud and reads the org's connections; also the step's Try again. */
	ClickedAddGcp: {},
	CompletedLoadGcpStatus: result(GcpCostStatus),
	PickedGcpConnector: { connectorId: GcpConnectorId },
	GotGcpTableDraftMessage: { message: Field.Message },
	GotGcpCommandCopyMessage: { message: CopyButton.Message },
	SubmittedGcpExport: {},
	CompletedAddGcp: { result: Schema.Result(GcpCostSourceAdded, LoadFailure) },
	/** Turns the dialog to the request form, its provider filled from the search. */
	ClickedRequestProvider: {},
	GotRequestMessage: { message: FeatureRequest.Message },
	ClickedBackToProviders: {},
	/** Opens the dialog on the provider's form, for the source that exists. */
	ClickedReplaceCredential: { provider: CredentialProvider },
	GotAddDialogMessage: { message: Dialog.Message },
	GotCredentialDraftMessage: { message: Field.Message },
	SubmittedCredential: {},
	CompletedSaveCredential: {
		provider: CredentialProvider,
		result: Schema.Result(Schema.Void, LoadFailure),
	},
	/** Opens the dialog on the org's GitHub installations, and reads them. */
	ClickedAddGithub: {},
	CompletedLoadGithubInstallations: {
		request: Schema.Number,
		result: Schema.Result(GithubCostInstallations, LoadFailure),
	},
	ClickedAddGithubInstallation: { installationId: VcsInstallationId },
	CompletedAddGithubSource: {
		installationId: VcsInstallationId,
		result: Schema.Result(GithubCostSourceAdded, LoadFailure),
	},
	ClickedRemoveSource: { sourceId: CostSourceId },
	GotRemoveDialogMessage: { message: Dialog.Message },
	ClickedConfirmRemove: {},
	CompletedRemoveCredential: {
		provider: CredentialProvider,
		result: Schema.Result(Schema.Void, LoadFailure),
	},
	CompletedRemoveGithubSource: { result: Schema.Result(GithubCostSourceRemoved, LoadFailure) },
	CompletedRemoveVercel: { result: Schema.Result(VercelCostSourceRemoved, LoadFailure) },
	CompletedRemovePlanetScale: { result: Schema.Result(PlanetScaleCostSourceRemoved, LoadFailure) },
	CompletedRemoveGcp: { result: Schema.Result(GcpCostSourceRemoved, LoadFailure) },
	CompletedLoadServiceLinks: { result: Schema.Result(CostServiceLinkListResponse, LoadFailure) },
	/** A table row's link action: opens the dialog on the row. */
	ClickedLinkRow: { target: LinkDialog.LinkTarget },
	GotLinkDialogMessage: { message: LinkDialog.Message },
	...ChartEnvMessages,
})
export type Message = typeof Message.Type
