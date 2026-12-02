// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add-source dialog's Vercel step: the team the org has connected, added with one click.
 * Nothing is typed: the connection already holds the token.
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { VercelCostAddRequest, type VercelCostStatus, type VercelCostTeam } from "@maple/domain/http"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { ListRow } from "@maple/views/kit/ListRow"
import { TextLink } from "@maple/views/kit/TextLink"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../../../platform/api-clients"
import { ReadVercelCostStatus } from "../../../../queries/cost-page"
import { COST_PROVIDERS } from "../../shared/providers"
import {
	AddSourceFrame,
	CONNECT_VERCEL_HREF,
	ConnectionStep,
	type ConnectionStepAction,
	ProviderMark,
	StepAlert,
	StepEvents,
	StepNote,
	StepPropsFields,
	VERCEL_INTEGRATION_HREF,
} from "./parts"

/** The API's code for a write refused because the org's connection changed under it. */
export const CONNECTION_CHANGED_CODE = "integration_connection_changed"

/**
 * What the step can do with the connection it read: only a `Ready` team can be added. A team that
 * is a source already can still have lost its token, which stops its sync.
 */
export type VercelStepState =
	| Readonly<{ _tag: "NotConnected" }>
	| Readonly<{ _tag: "TokenRejected" | "Ready"; team: VercelCostTeam }>
	| Readonly<{ _tag: "Added"; team: VercelCostTeam; isTokenRejected: boolean }>

export const vercelStepOf = (status: VercelCostStatus): VercelStepState => {
	if (status.team === null) return { _tag: "NotConnected" }
	return status.added
		? { _tag: "Added", team: status.team, isTokenRejected: status.authFailed }
		: { _tag: status.authFailed ? "TokenRejected" : "Ready", team: status.team }
}

const Msg = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedAdd: {},
	ClickedBack: {},
	RequestedClose: {},
	SucceededAdd: {},
	FailedAdd: { message: Schema.String, isConnectionChanged: Schema.Boolean },
})
type Msg = typeof Msg.Type

/** Makes the connected team a cost source. It names the team on show: one connected since is refused. */
export class AddVercelCostSource extends Command.Service<AddVercelCostSource>()("cost/AddVercelSource", {
	args: { teamId: Schema.String },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ teamId }) =>
					client.vercelCost.add({ payload: new VercelCostAddRequest({ teamId }) }).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededAdd(),
							onFailure: (error) => {
								const failure = toLoadFailure(error)
								return Msg.FailedAdd({
									message: failureMessage(failure),
									isConnectionChanged: failure.code === CONNECTION_CHANGED_CODE,
								})
							},
						}),
					),
		),
	)
}

export const VercelStepDef = Html.component({
	name: "CostVercelStep",
	props: Schema.Struct(StepPropsFields),
	model: Schema.Struct({
		/** Bumped to read the connection again: Try again, or a refusal because it changed. */
		read: Schema.Number,
		isSaving: Schema.Boolean,
		/** Why Vercel refused the last add, shown in the step until it is left. */
		error: Schema.NullOr(Schema.String),
	}),
	message: Msg,
	events: StepEvents,
	queries: {
		status: {
			query: ReadVercelCostStatus,
			args: ({ props, model }) => ({ orgId: props.orgId, opening: props.opening * 1000 + model.read }),
		},
	},
})

type H = Html.H<Msg>

const TeamRow = (h: H, team: VercelCostTeam, isAdded: boolean) =>
	ListRow(h, {
		leading: ProviderMark(h, COST_PROVIDERS.vercel),
		title: team.name,
		meta: team.slug,
		trailing: isAdded ? Badge(h, { variant: "muted", size: "sm" }).children("Already added") : undefined,
	})

const content = (h: H, error: string | null, step: VercelStepState) => {
	switch (step._tag) {
		case "NotConnected":
			return [
				StepNote(h, "sm").children(
					"No Vercel team is connected yet. Connect one, then add it here as a cost source.",
				),
			]
		case "Added":
			return [
				TeamRow(h, step.team, true),
				step.isTokenRejected &&
					StepAlert(h, "warn", [
						"Vercel rejected this team's token, so its cost has stopped syncing. Replace the token on the Vercel connection.",
					]),
			]
		case "TokenRejected":
			return [
				TeamRow(h, step.team, false),
				StepAlert(h, "warn", [
					"Vercel rejected this team's token. Replace the token on the Vercel connection, then add the team here.",
				]),
			]
		case "Ready":
			return [
				TeamRow(h, step.team, false),
				StepNote(h).children(
					"Maple reads this month and the last at once, then every day from here on. Older months fill in after that, back to eleven months. The connection's token needs an Owner, Member, Developer, Security, Billing or Enterprise Viewer role on the team.",
				),
				// A refusal is about the token: the way on is the connection, where it is replaced.
				error !== null &&
					StepAlert(h, "crit", [
						error,
						TextLink(h, {
							href: VERCEL_INTEGRATION_HREF,
							tone: "inherit",
							// The description is a column: the link keeps its own width.
							className: "self-start underline",
						}).children("Open the Vercel connection"),
					]),
			]
	}
}

/** The step's primary action, by what the connection allows: add it, connect one, or fix its token. */
const primary = (isSaving: boolean, step: VercelStepState): ConnectionStepAction<Msg> | null => {
	const connection = { label: "Open the Vercel connection", href: VERCEL_INTEGRATION_HREF }
	switch (step._tag) {
		case "NotConnected":
			return { label: "Connect Vercel", href: CONNECT_VERCEL_HREF }
		case "Added":
			return step.isTokenRejected ? connection : null
		case "TokenRejected":
			return connection
		case "Ready":
			return { label: "Add source", onClick: Msg.ClickedAdd(), isLoading: isSaving }
	}
}

/** The VercelStep init, update and view; tests make it again over a seeded Model. */
export const vercelStepImpl: Parameters<typeof VercelStepDef.make>[0] = {
	init: ($) => $.set({ read: 0, isSaving: false, error: null }),
	update: {
		ClickedRetry: ($) => $.evolve({ read: $.model.read + 1, error: null }),
		ClickedBack: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.ClickedBack())),
		RequestedClose: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.RequestedClose())),
		ClickedAdd: ($) => {
			const status = $.queries.status
			const step = status._tag === "Success" && !status.waiting ? vercelStepOf(status.value) : null
			return $.model.isSaving || step === null || step._tag !== "Ready"
				? $.model
				: $.evolve({ isSaving: true, error: null })
						.run(AddVercelCostSource.make({ teamId: step.team.id }))
						.emit(StepEvents.ChangedSaving({ isSaving: true }))
		},
		SucceededAdd: ($) =>
			$.evolve({ isSaving: false })
				.emit(StepEvents.ChangedSaving({ isSaving: false }))
				.emit(
					StepEvents.Added({
						title: "Vercel added",
						description: "The first sync runs within a few minutes.",
					}),
				),
		// A refused add keeps the dialog open with Vercel's reason under the team. When the reason is
		// that the connection changed, it is read again: the team on show is the one to add now.
		FailedAdd: ($, { message, isConnectionChanged }) =>
			$.evolve({
				isSaving: false,
				error: message,
				read: isConnectionChanged ? $.model.read + 1 : $.model.read,
			}).emit(StepEvents.ChangedSaving({ isSaving: false })),
	},
	view: (h, model) =>
		AddSourceFrame(h, {
			open: h.props.open,
			onClose: Msg.RequestedClose(),
			content: () =>
				ConnectionStep(h, {
					title: "Add Vercel",
					trail: "Vercel",
					description:
						"Maple reads what Vercel bills the team each day by product, project and region, plan fees included.",
					read: h.queries.status,
					readingLabel: "Reading the Vercel connection",
					onRetry: Msg.ClickedRetry(),
					content: (status) => content(h, model.error, vercelStepOf(status)),
					primary: (status) => primary(model.isSaving, vercelStepOf(status)),
					onBack: Msg.ClickedBack(),
					isBusy: model.isSaving,
				}),
		}),
}

export const VercelStepNoDeps = VercelStepDef.make(vercelStepImpl)

export const VercelStep = VercelStepNoDeps.pipe(
	Component.provide([ReadVercelCostStatus.layer, AddVercelCostSource.layer]),
)
