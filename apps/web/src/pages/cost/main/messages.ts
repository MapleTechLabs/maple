// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cost page's messages, and the Commands that answer with them. */
import { Command, UiSchema } from "effect/ui"
import { CostBreakdownSortBy, CostSourceSummary } from "@maple/domain/http"
import { VcsInstallationId } from "@maple/domain/vcs"
import { CostSourceId } from "@maple/primitives"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { FilterSectionsMessage, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Duration, Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { COST_GROUP_BYS } from "../../../route/search"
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
	PickedChartMode: { mode: Schema.Literals(["daily", "cumulative"]) },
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
 * org's Vercel or PlanetScale source, or a GCP export. None for an AWS source, which leaves with its
 * connection's Cost module on the integration's page, or a GitHub one naming no installation.
 */
export type RemovalCall =
	| Readonly<{ _tag: "Credential"; provider: CredentialProvider }>
	| Readonly<{ _tag: "Github"; installationId: VcsInstallationId }>
	| Readonly<{ _tag: "Vercel" }>
	| Readonly<{ _tag: "PlanetScale" }>
	| Readonly<{ _tag: "Gcp"; exportId: string }>

export const removalCallOf = (source: CostSourceSummary): Option.Option<RemovalCall> => {
	switch (source.provider) {
		case "openrouter":
		case "cloudflare":
		case "anthropic":
		case "openai":
		case "morph":
			return Option.some({ _tag: "Credential", provider: source.provider })
		case "github":
			return Option.map(decodeInstallationId(source.connectionRef), (installationId) => ({
				_tag: "Github" as const,
				installationId,
			}))
		case "vercel":
			return Option.some({ _tag: "Vercel" })
		// The org has one PlanetScale connection, so one source at most: the call names none.
		case "planetscale":
			return Option.some({ _tag: "PlanetScale" })
		// The source's connection is the billing export it reads.
		case "gcp":
			return Option.some({ _tag: "Gcp", exportId: source.connectionRef })
		case "aws":
			return Option.none()
	}
}

type Client = MapleInternalApiClient["Service"]

/** Deletes a pasted credential, which takes its source with it. */
const credentialRemoval = (
	client: Client,
	provider: CredentialProvider,
): Effect.Effect<void, LoadFailure> => {
	switch (provider) {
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
	}
}

const removal = (call: RemovalCall) =>
	Effect.flatMap(MapleInternalApiClient, (client): Effect.Effect<void, LoadFailure> => {
		switch (call._tag) {
			case "Credential":
				return credentialRemoval(client, call.provider)
			case "Github":
				return written(client.githubCost.remove({ params: { installationId: call.installationId } }))
			case "Vercel":
				return written(client.vercelCost.remove())
			case "PlanetScale":
				return written(client.planetScaleCost.remove())
			case "Gcp":
				return written(client.gcpCost.remove({ params: { exportId: call.exportId } }))
		}
	})

/** Whether the page offers Remove on `source`: every provider but AWS. */
export const isRemovable = (source: CostSourceSummary): boolean => Option.isSome(removalCallOf(source))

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
					Option.match(removalCallOf(source), {
						onNone: () => Effect.fail(toLoadFailure("This source is not removed here")),
						onSome: removal,
					}).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => Msg.SucceededRemove({ sourceId: source.id }),
							onFailure: (error) => Msg.FailedRemove({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}
