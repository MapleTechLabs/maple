/**
 * PlanetScale's card state, messages, reads and writes, as `page/infra-integrations/planetscale/integration`:
 * the Edit data dialog (organization and branch globs), the feature switches and the watch for first metrics.
 */
import { Command, Query, UiSchema } from "effect/ui"
import {
	V2PlanetScaleFeaturesRequest,
	V2PlanetScaleMetricsTokenRequest,
	V2PlanetScaleOrganizationList,
	V2PlanetScaleSelectOrganizationRequest,
} from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Effect, Schema } from "effect"
import { FeatureSwitchesModel, initFeatureSwitches } from "../model/feature-switches"
import {
	PlanetscaleFeatureFlag,
	PlanetscaleFeatureSwitches,
	PlanetscaleMetricsMethod,
} from "../../infra-integrations/model/planetscale/integration/planetscale"
import { FlowSpec } from "../../sources/connect/flow"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"

export const PlanetscaleCardModel = Schema.Struct({
	/** Edit data: the organization and branch globs, seeded from the saved binding on open. */
	isPickerOpen: Schema.Boolean,
	selectedOrg: Schema.NullOr(Schema.String),
	includeBranches: Field.Model,
	excludeBranches: Field.Model,
	isSelecting: Schema.Boolean,
	/** The first clock read while awaiting first metrics; null while not awaiting. */
	watchStartedAt: Schema.NullOr(Schema.Number),
	/** The card's clock once the watch has read one; null follows the page's. */
	clockMs: Schema.NullOr(Schema.Number),
	/** The page's connect count already answered with a fresh watch. */
	seenConnects: Schema.Number,
	/** The feature switches: each toggle saves at once. */
	features: FeatureSwitchesModel(PlanetscaleFeatureSwitches),
	/** `/sources/new`: the picker took the saved binding (until then the flow draws it from the status). */
	isPickerSeeded: Schema.Boolean,
	/** Connect's metrics choice: picked here, else what the connection uses today. */
	metricsMethod: Schema.NullOr(PlanetscaleMetricsMethod),
	tokenId: Field.Model,
	tokenSecret: Field.Model,
	isSavingToken: Schema.Boolean,
	/** PlanetScale rejected the token; nothing was saved. */
	tokenError: Schema.NullOr(Schema.String),
	/** A token is attached and the form to swap it is open. */
	isReplacingToken: Schema.Boolean,
})
export type PlanetscaleCardModel = typeof PlanetscaleCardModel.Type

export const initPlanetscaleCard = (seenConnects = 0): PlanetscaleCardModel => ({
	isPickerOpen: false,
	selectedOrg: null,
	includeBranches: Field.init(),
	excludeBranches: Field.init(),
	isSelecting: false,
	watchStartedAt: null,
	clockMs: null,
	seenConnects,
	features: initFeatureSwitches,
	isPickerSeeded: false,
	metricsMethod: null,
	tokenId: Field.init(),
	tokenSecret: Field.init(),
	isSavingToken: false,
	tokenError: null,
	isReplacingToken: false,
})

const Failure = Schema.NullOr(LoadFailure)
const BranchField = Schema.Literals(["include", "exclude"])
export type BranchField = typeof BranchField.Type
const TokenField = Schema.Literals(["id", "secret"])
export type TokenField = typeof TokenField.Type

export const PlanetscaleCardMessage = UiSchema.TaggedEnum({
	ClickedEditData: {},
	ClosedPicker: {},
	SelectedOrganization: { name: Schema.String },
	ChangedBranches: { field: BranchField, value: Schema.String },
	FocusedBranches: { field: BranchField },
	BlurredBranches: { field: BranchField },
	SubmittedOrganization: {},
	CompletedSelectOrganization: { organization: Schema.String, failure: Failure },
	/** While first metrics are awaited: every 5 s, then every minute; the first read opens the window. */
	TickedWatch: { nowMs: Schema.Number, isFirst: Schema.Boolean },
	/** Restarts the watch once it ran out. */
	ClickedCheckAgain: {},
	/** The page saw a new connect: the renewed grant gets its own full window. */
	Connected: { version: Schema.Number },
	ToggledFeature: { flag: PlanetscaleFeatureFlag },
	CompletedFeatures: { failure: Failure },
	ClickedConnect: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
	SelectedMetricsMethod: { method: PlanetscaleMetricsMethod },
	ChangedToken: { field: TokenField, value: Schema.String },
	FocusedToken: { field: TokenField },
	BlurredToken: { field: TokenField },
	SubmittedToken: {},
	CompletedToken: { failure: Failure },
	/** Opens or closes the form that swaps the attached token. */
	ClickedReplaceToken: {},
	/** `/sources/new`: where the flow stands, each time it changes. */
	ReportedFlow: { spec: FlowSpec },
})
export type PlanetscaleCardMessage = typeof PlanetscaleCardMessage.Type

/** The organizations the OAuth grant reaches, for Edit data. */
export class PlanetscaleOrganizations extends Query.Service<PlanetscaleOrganizations>()(
	"maple/IntegrationsPlanetscaleOrganizations",
	{
		args: { orgId: Schema.String },
		success: V2PlanetScaleOrganizationList,
		error: LoadFailure,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () => client.planetscaleIntegration.organizations().pipe(Effect.mapError(toLoadFailure))
		}),
	)
}

/** Empty lists are sent too: the API keeps a list it is not sent, so a cleared filter would stay. */
export const selectOrganizationRequest = (
	selection: Readonly<{
		organization: string
		includeBranches: ReadonlyArray<string>
		excludeBranches: ReadonlyArray<string>
	}>,
) => ({
	organization: selection.organization,
	include_branches: selection.includeBranches,
	exclude_branches: selection.excludeBranches,
})

/** Binds the grant to one organization with its branch globs; re-submitting edits them. */
export class SelectPlanetscaleOrganization extends Command.Service<SelectPlanetscaleOrganization>()(
	"integrations/SelectPlanetscaleOrganization",
	{
		args: {
			organization: Schema.String,
			includeBranches: Schema.Array(Schema.String),
			excludeBranches: Schema.Array(Schema.String),
		},
		error: LoadFailure,
		invalidates: () => [PlanetscaleStatus, PlanetscaleDatabases, PlanetscaleOrganizations],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return (selection) =>
				Schema.decodeEffect(V2PlanetScaleSelectOrganizationRequest)(
					selectOrganizationRequest(selection),
				).pipe(
					Effect.flatMap((payload) =>
						client.planetscaleIntegration.selectOrganization({ payload }),
					),
					Effect.asVoid,
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** `updateFeatures` with only the toggled switch, so a stale tab never rewrites the other. */
export class SavePlanetscaleFeatures extends Command.Service<SavePlanetscaleFeatures>()(
	"integrations/SavePlanetscaleFeatures",
	{
		args: { flag: PlanetscaleFeatureFlag, enabled: Schema.Boolean },
		error: LoadFailure,
		invalidates: () => [PlanetscaleStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ flag, enabled }) =>
				Schema.decodeEffect(V2PlanetScaleFeaturesRequest)(
					flag === "metricsEnabled" ? { metrics_enabled: enabled } : { events_enabled: enabled },
				).pipe(
					Effect.flatMap((payload) => client.planetscaleIntegration.updateFeatures({ payload })),
					Effect.asVoid,
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** Attaches a service token for branch metrics; PlanetScale checks it before Maple stores it. */
export class SetPlanetscaleMetricsToken extends Command.Service<SetPlanetscaleMetricsToken>()(
	"integrations/SetPlanetscaleMetricsToken",
	{
		args: { tokenId: Schema.String, tokenSecret: Schema.String },
		error: LoadFailure,
		invalidates: () => [PlanetscaleStatus, PlanetscaleDatabases],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ tokenId, tokenSecret }) =>
				Schema.decodeEffect(V2PlanetScaleMetricsTokenRequest)({
					token_id: tokenId,
					token_secret: tokenSecret,
				}).pipe(
					Effect.flatMap((payload) => client.planetscaleIntegration.setMetricsToken({ payload })),
					Effect.asVoid,
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** Every layer PlanetScale's card needs beyond the hub's. */
export const planetscaleCardLayers = [
	PlanetscaleOrganizations.layer,
	SelectPlanetscaleOrganization.layer,
	SavePlanetscaleFeatures.layer,
	SetPlanetscaleMetricsToken.layer,
] as const
