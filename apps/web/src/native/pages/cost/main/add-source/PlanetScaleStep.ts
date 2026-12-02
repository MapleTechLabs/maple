// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add-source dialog's PlanetScale step: the organization the org has connected, added with one
 * click. Nothing is typed: the connection already holds the authorization.
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
	PLANETSCALE_COST_RECONNECT_CODE,
	PlanetScaleCostAddRequest,
	type PlanetScaleCostStatus,
} from "@maple/domain/http"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { ListRow } from "@maple/views/kit/ListRow"
import { TextLink } from "@maple/views/kit/TextLink"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../../../platform/api-clients"
import { ReadPlanetScaleCostStatus } from "../../../../queries/cost-page"
import { COST_PROVIDERS } from "../../shared/providers"
import {
	AddSourceFrame,
	CONNECT_PLANETSCALE_HREF,
	ConnectionStep,
	type ConnectionStepAction,
	PLANETSCALE_INTEGRATION_HREF,
	ProviderMark,
	StepAlert,
	StepEvents,
	StepNote,
	StepPropsFields,
} from "./parts"

/**
 * What the step can do with the connection it read: only a `Ready` organization can be added. One
 * that is a source already can still have lost its access to invoices, which stops its sync.
 */
export type PlanetScaleStepState =
	| Readonly<{ _tag: "NotConnected" }>
	| Readonly<{ _tag: "NeedsReconnect" | "Ready"; organization: string }>
	| Readonly<{ _tag: "Added"; organization: string; needsReconnect: boolean }>

export const planetScaleStepOf = (status: PlanetScaleCostStatus): PlanetScaleStepState => {
	if (status.organization === null) return { _tag: "NotConnected" }
	return status.added
		? { _tag: "Added", organization: status.organization, needsReconnect: !status.invoiceAccess }
		: { _tag: status.invoiceAccess ? "Ready" : "NeedsReconnect", organization: status.organization }
}

/** Why PlanetScale refused an add, and whether only connecting it again fixes that. */
const AddError = Schema.Struct({ message: Schema.String, needsReconnect: Schema.Boolean })
type AddError = typeof AddError.Type

const Msg = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedAdd: {},
	ClickedBack: {},
	RequestedClose: {},
	SucceededAdd: {},
	FailedAdd: { error: AddError },
})
type Msg = typeof Msg.Type

/** Makes the organization a cost source. It names the one on show: one bound since is refused. */
export class AddPlanetScaleCostSource extends Command.Service<AddPlanetScaleCostSource>()(
	"cost/AddPlanetScaleSource",
	{ args: { organization: Schema.String }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ organization }) =>
					client.planetScaleCost
						.add({ payload: new PlanetScaleCostAddRequest({ organization }) })
						.pipe(
							Effect.match({
								onSuccess: () => Msg.SucceededAdd(),
								onFailure: (raw) => {
									const failure = toLoadFailure(raw)
									return Msg.FailedAdd({
										error: {
											message: failureMessage(failure),
											needsReconnect: failure.code === PLANETSCALE_COST_RECONNECT_CODE,
										},
									})
								},
							}),
						),
		),
	)
}

export const PlanetScaleStepDef = Html.component({
	name: "CostPlanetScaleStep",
	props: Schema.Struct(StepPropsFields),
	model: Schema.Struct({
		/** Bumped to read the connection again: Try again, or after any refusal. */
		read: Schema.Number,
		isSaving: Schema.Boolean,
		/** Why the last add was refused, shown in the step until it is left. */
		error: Schema.NullOr(AddError),
	}),
	message: Msg,
	events: StepEvents,
	queries: {
		status: {
			query: ReadPlanetScaleCostStatus,
			args: ({ props, model }) => ({ orgId: props.orgId, opening: props.opening * 1000 + model.read }),
		},
	},
})

type H = Html.H<Msg>

const RECONNECT = "Reconnect PlanetScale"

const OrganizationRow = (h: H, organization: string, isAdded: boolean) =>
	ListRow(h, {
		leading: ProviderMark(h, COST_PROVIDERS.planetscale),
		title: organization,
		meta: "PlanetScale organization",
		trailing: isAdded ? Badge(h, { variant: "muted", size: "sm" }).children("Already added") : undefined,
	})

const ReconnectLink = (h: H) =>
	TextLink(h, {
		href: PLANETSCALE_INTEGRATION_HREF,
		tone: "inherit",
		// The description is a column: the link keeps its own width.
		className: "self-start underline",
	}).children(RECONNECT)

const content = (h: H, error: AddError | null, step: PlanetScaleStepState) => {
	switch (step._tag) {
		case "NotConnected":
			return [
				StepNote(h, "sm").children(
					"PlanetScale is not connected yet. Connect it, then add its organization here as a cost source.",
				),
			]
		case "Added":
			return [
				OrganizationRow(h, step.organization, true),
				step.needsReconnect &&
					StepAlert(h, "warn", [
						"The PlanetScale connection can no longer read invoices, so this source has stopped syncing. Reconnect PlanetScale to grant access to invoices.",
					]),
			]
		case "NeedsReconnect":
			return [
				OrganizationRow(h, step.organization, false),
				StepAlert(h, "warn", [
					"Reconnect PlanetScale to grant access to invoices. This connection was authorized without it. Then add the organization here.",
				]),
			]
		case "Ready":
			return [
				OrganizationRow(h, step.organization, false),
				StepNote(h).children(
					"Maple reads this month and the last at once, then the year before, and every day from here on. Nothing is pasted: it reads through the PlanetScale connection.",
				),
				// Only a grant to authorize again is fixed on the connection.
				error !== null &&
					StepAlert(h, "crit", [error.message, error.needsReconnect && ReconnectLink(h)]),
			]
	}
}

/** The step's primary action, by what the connection allows: add it, connect one, or authorize it again. */
const primary = (isSaving: boolean, step: PlanetScaleStepState): ConnectionStepAction<Msg> | null => {
	const reconnect = { label: RECONNECT, href: PLANETSCALE_INTEGRATION_HREF }
	switch (step._tag) {
		case "NotConnected":
			return { label: "Connect PlanetScale", href: CONNECT_PLANETSCALE_HREF }
		case "Added":
			return step.needsReconnect ? reconnect : null
		case "NeedsReconnect":
			return reconnect
		case "Ready":
			return { label: "Add source", onClick: Msg.ClickedAdd(), isLoading: isSaving }
	}
}

/** The PlanetScaleStep init, update and view; tests make it again over a seeded Model. */
export const planetScaleStepImpl: Parameters<typeof PlanetScaleStepDef.make>[0] = {
	init: ($) => $.set({ read: 0, isSaving: false, error: null }),
	update: {
		ClickedRetry: ($) => $.evolve({ read: $.model.read + 1, error: null }),
		ClickedBack: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.ClickedBack())),
		RequestedClose: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.RequestedClose())),
		ClickedAdd: ($) => {
			const status = $.queries.status
			const step = status._tag === "Success" && !status.waiting ? planetScaleStepOf(status.value) : null
			return $.model.isSaving || step === null || step._tag !== "Ready"
				? $.model
				: $.evolve({ isSaving: true, error: null })
						.run(AddPlanetScaleCostSource.make({ organization: step.organization }))
						.emit(StepEvents.ChangedSaving({ isSaving: true }))
		},
		SucceededAdd: ($) =>
			$.evolve({ isSaving: false })
				.emit(StepEvents.ChangedSaving({ isSaving: false }))
				.emit(
					StepEvents.Added({
						title: "PlanetScale added",
						description: "The first sync runs within a few minutes.",
					}),
				),
		// A refused add keeps the reason under the organization and reads the connection again,
		// whatever the reason: a grant refused or an organization bound since both leave the one on
		// show stale, and a retry would send it again.
		FailedAdd: ($, { error }) =>
			$.evolve({ isSaving: false, error, read: $.model.read + 1 }).emit(
				StepEvents.ChangedSaving({ isSaving: false }),
			),
	},
	view: (h, model) =>
		AddSourceFrame(h, {
			open: h.props.open,
			onClose: Msg.RequestedClose(),
			content: () =>
				ConnectionStep(h, {
					title: "Add PlanetScale",
					trail: "PlanetScale",
					description:
						"PlanetScale bills by the month, so Maple spreads each invoice line evenly over the days its branch ran.",
					read: h.queries.status,
					readingLabel: "Reading the PlanetScale connection",
					onRetry: Msg.ClickedRetry(),
					content: (status) => content(h, model.error, planetScaleStepOf(status)),
					primary: (status) => primary(model.isSaving, planetScaleStepOf(status)),
					onBack: Msg.ClickedBack(),
					isBusy: model.isSaving,
				}),
		}),
}

export const PlanetScaleStepNoDeps = PlanetScaleStepDef.make(planetScaleStepImpl)

export const PlanetScaleStep = PlanetScaleStepNoDeps.pipe(
	Component.provide([ReadPlanetScaleCostStatus.layer, AddPlanetScaleCostSource.layer]),
)
