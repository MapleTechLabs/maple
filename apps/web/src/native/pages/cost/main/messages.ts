// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cost page's messages, and the Commands that answer with them. */
import { Command, UiSchema } from "@effect/ui"
import { CostBreakdownSortBy, CostSourceSummary } from "@maple/domain/http"
import { VcsInstallationId } from "@maple/domain/vcs"
import { CostSourceId } from "@maple/primitives"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing"
import { FilterSectionsMessage, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Duration, Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { COST_GROUP_BYS } from "../../../../route/search"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { CredentialProvider } from "../shared/providers"
import { PickedStep } from "./add-source/PickStep"
import { LinkTarget } from "./link-dialog/target"

const GroupBy = Schema.Literals(COST_GROUP_BYS)

/** Where the add-source dialog opens: the providers, or a credential's form to replace it. */
export const AddOpening = Schema.Union([Schema.Literal("pick"), CredentialProvider])
export type AddOpening = typeof AddOpening.Type

export const CostMessage = UiSchema.TaggedEnum({
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	/** Any failed read's Try again: asks again for every read of the page. */
	ClickedRetry: {},
	PickedGroupBy: { groupBy: GroupBy },
	ClickedSort: { sort: CostBreakdownSortBy },
	/** A rail checkbox: the value joins the dimension's filter, or leaves it. */
	ToggledFacetValue: { dimension: GroupBy, value: Schema.String },
	/** A rail row's Only: the dimension filtered to that value alone. */
	ClickedOnlyFacetValue: { dimension: GroupBy, value: Schema.String },
	ClickedRemoveFilter: { dimension: GroupBy, value: Schema.String },
	ClickedClearFilters: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	GotChartMessage: { message: Chart.Message },
	/** Opens the add-source dialog on the providers. */
	ClickedAddSource: {},
	/** Opens the dialog on the provider's form, for the source that exists. */
	ClickedReplaceCredential: { provider: CredentialProvider },
	ChangedProviderSearch: { value: Schema.String },
	/** A provider card: the dialog turns to its form or its connection's step. */
	PickedStep: { step: PickedStep },
	/** Turns the dialog to the request form, its provider filled from the search. */
	ClickedRequestProvider: {},
	ClickedBackToProviders: {},
	/** The dialog asked to close (Escape, Close, outside); refused while a save is in flight. */
	ClosedAddDialog: {},
	/** A save in the dialog started or ended. */
	ChangedAddSaving: { isSaving: Schema.Boolean },
	/** A source was added or its credential replaced: the dialog closes and the page reads again. */
	AddedSource: { title: Schema.String, description: Schema.String },
	/** The request step sent its request: the dialog closes and thanks them. */
	SentRequest: {},
	/** The sources read after a write settled (answered or failed): its rows are the real ones again. */
	SettledSources: {},
	ClickedRemoveSource: { sourceId: CostSourceId },
	ClosedRemoveDialog: {},
	ClickedConfirmRemove: {},
	SucceededRemove: { sourceId: CostSourceId },
	FailedRemove: { failure: LoadFailure },
	/** A table row's link action: opens the link dialog on the row. */
	ClickedLinkRow: { target: LinkTarget },
	ClosedLinkDialog: {},
	/** A link was saved or removed: the links and the cost by service are read again. */
	ChangedLinks: { toast: Schema.String },
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type CostMessage = typeof CostMessage.Type
const Msg = CostMessage

/** How long Reload shows its spinner. */
export const CompleteCostReloadSpin = Command.make(
	"cost/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(Duration.toMillis(RELOAD_SPIN)), Msg.CompletedReloadSpin({ version })),
)

/** The rail's remembered section states, read on entry. */
export const ReadCostFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => Msg.ReadRememberedSections({ remembered })),
	)

const decodeInstallationId = Schema.decodeUnknownOption(VcsInstallationId)

/** A write's answer as the page reads it: whether it worked, and why not. */
const written = <A, E>(write: Effect.Effect<A, E>): Effect.Effect<void, LoadFailure> =>
	write.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))

/**
 * The call that removes `source`: its pasted credential, the GitHub source of its installation, the
 * org's Vercel or PlanetScale source, or a GCP export. An AWS source leaves with its connection's
 * Cost module, on the integration's page: there is no call.
 */
const removal = (source: CostSourceSummary) =>
	Effect.flatMap(MapleInternalApiClient, (client): Effect.Effect<void, LoadFailure> => {
		switch (source.provider) {
			case "openrouter":
				return written(client.openRouterCost.remove())
			case "cloudflare":
				return written(client.cloudflareCost.remove())
			case "anthropic":
				return written(client.anthropicCost.remove())
			case "openai":
				return written(client.openaiCost.remove())
			case "morph":
				return written(client.morphCost.remove())
			case "github":
				return Option.match(decodeInstallationId(source.connectionRef), {
					onNone: () => Effect.fail(toLoadFailure("This GitHub source names no installation")),
					onSome: (installationId) =>
						written(client.githubCost.remove({ params: { installationId } })),
				})
			case "vercel":
				return written(client.vercelCost.remove())
			// The org has one PlanetScale connection, so one source at most: the call names none.
			case "planetscale":
				return written(client.planetScaleCost.remove())
			// The source's connection is the billing export it reads.
			case "gcp":
				return written(client.gcpCost.remove({ params: { exportId: source.connectionRef } }))
			case "aws":
				return Effect.fail(toLoadFailure("An AWS source leaves with its connection's Cost module"))
		}
	})

/** Whether the page offers Remove on `source`: every provider but AWS. */
export const isRemovable = (source: CostSourceSummary): boolean => source.provider !== "aws"

/** Removes a source; the page drops its row at once and reads the sources and cost again. */
export class RemoveCostSource extends Command.Service<RemoveCostSource>()("cost/RemoveSource", {
	args: { source: CostSourceSummary },
	success: CostMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ source }) =>
					removal(source).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => Msg.SucceededRemove({ sourceId: source.id }),
							onFailure: (error) => Msg.FailedRemove({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}
