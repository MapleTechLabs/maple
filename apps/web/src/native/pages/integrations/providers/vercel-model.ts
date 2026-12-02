// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Vercel's card state, messages and writes, as `page/infra-integrations/vercel/integration`: the
 * configure dialog (connect, Configure, a new token) as steps, its "Forward less" confirmation, and
 * the issue alerts' re-apply. The card owns `open` for both dialogs.
 */
import { Command, UiSchema } from "@effect/ui"
import {
	VercelConnectRequest,
	VercelDiscoverRequest,
	VercelDiscoverResponse,
	type VercelIntegrationStatus,
	VercelProjectScope,
	VercelSettingsRequest,
	VercelTeam,
} from "@maple/domain/http"
import { displayError, isUnexpectedError } from "@maple/web-data/lib/error-messages"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Effect, Record as Rec, Schema } from "effect"
import {
	DEFAULT_VERCEL_DRAFT,
	draftOf,
	draftProblem,
	settingsPatch,
	stoppedByDraft,
	type VercelDraft,
} from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import {
	VercelConfigureTarget,
	VercelDraftSchema,
	VercelSignal,
} from "../../../../page/infra-integrations/vercel/integration/vercel-schema"
import { MapleInternalApiClient } from "../../../../platform/api-clients"

export const VercelConfigure = Schema.Struct({
	target: VercelConfigureTarget,
	/** "Forward less from Vercel?", over the settings step. */
	isConfirmOpen: Schema.Boolean,
	token: Field.Model,
	/** The token's teams once looked up; the team step shows while there are several. */
	teams: Schema.NullOr(Schema.Array(VercelTeam)),
	/** The picked team's id. */
	team: Schema.NullOr(Schema.String),
	/** The picked team's projects: the settings step shows once they are known. */
	projects: Schema.NullOr(VercelDiscoverResponse.fields.projects),
	draft: VercelDraftSchema,
	projectQuery: Schema.String,
	error: Schema.NullOr(Schema.String),
	isLookingUp: Schema.Boolean,
	isSaving: Schema.Boolean,
})
export type VercelConfigure = typeof VercelConfigure.Type

export const VercelCardModel = Schema.Struct({
	isReapplying: Schema.Boolean,
	/** The configure dialog, open while set. */
	configure: Schema.NullOr(VercelConfigure),
	/** The card's clock once its settle tick has read one; null follows the page's. */
	clockMs: Schema.NullOr(Schema.Number),
})
export type VercelCardModel = typeof VercelCardModel.Type

export const initVercelCard = (): VercelCardModel => ({ isReapplying: false, configure: null, clockMs: null })

/** The dialog on `target`: Configure and a new token start from the saved connection. */
export const initVercelConfigure = (
	target: VercelConfigureTarget,
	status: VercelIntegrationStatus | null,
): VercelConfigure => {
	const connected = target !== "connect" && status !== null && status.connected ? status : null
	return {
		target: connected === null ? "connect" : target,
		isConfirmOpen: false,
		token: Field.init(),
		teams: null,
		team: null,
		projects:
			connected === null
				? null
				: Arr.map(connected.projects, ({ id, name, framework }) => ({ id, name, framework })),
		draft: connected === null ? DEFAULT_VERCEL_DRAFT : draftOf(connected),
		projectQuery: "",
		error: null,
		isLookingUp: false,
		isSaving: false,
	}
}

export const VercelCardMessage = UiSchema.TaggedEnum({
	/** Every 15 s while a fresh connection waits for its first sync. */
	TickedSettle: { nowMs: Schema.Number },
	/** An issue alert's "Re-apply drains": an empty settings save. */
	ClickedReapply: {},
	CompletedReapply: { error: Schema.NullOr(Schema.String) },
	ClickedConfigure: { target: VercelConfigureTarget },
	/** The X, Escape and Cancel. */
	ClosedConfigure: {},
	ChangedToken: { value: Schema.String },
	FocusedToken: {},
	BlurredToken: {},
	/** The token step's form submit: look the token up, or save it as the new token. */
	SubmittedToken: {},
	CompletedDiscover: {
		forTeam: Schema.NullOr(Schema.String),
		response: Schema.NullOr(VercelDiscoverResponse),
		error: Schema.NullOr(Schema.String),
	},
	PickedTeam: { id: Schema.String },
	/** An arrow key in the team list: pick that team and focus its radio. */
	MovedTeam: { id: Schema.String, itemId: Schema.String },
	FocusedTeam: {},
	SubmittedTeam: {},
	ClickedConfigureBack: {},
	ToggledSignal: { signal: VercelSignal },
	ChangedScope: { scope: VercelProjectScope },
	ToggledProject: { id: Schema.String },
	ChangedProjectQuery: { value: Schema.String },
	ChangedSampling: { value: Schema.String },
	SubmittedConnect: {},
	CompletedConnect: {
		mode: Schema.Literals(["connect", "token"]),
		teamName: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
	},
	/** The settings step's "Save and apply": straight to Vercel, or through the confirmation. */
	ClickedSave: {},
	ClosedConfirm: {},
	ConfirmedSave: {},
	CompletedSave: { error: Schema.NullOr(Schema.String) },
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
})
export type VercelCardMessage = typeof VercelCardMessage.Type

/** The settings as saved, and what the draft would change. */
export const settingsChange = (status: VercelIntegrationStatus, draft: VercelDraft) => {
	const saved = draftOf(status)
	const patch = settingsPatch(saved, draft)
	return {
		patch,
		isChanged: Rec.size<string, unknown>(patch) > 0,
		problem: draftProblem(draft),
		stops: stoppedByDraft(
			saved,
			draft,
			new Map(Arr.map(status.projects, (project) => [project.id, project.name])),
		),
	}
}

/** The API's own words, or the fallback for an unexpected failure. */
const errorText = (fallback: string) => (error: unknown) => {
	const presentation = displayError(error)
	return isUnexpectedError(presentation) ? fallback : presentation.message
}

/** Lists the token's teams, and one team's projects (`forTeam`, or the only team). */
export class DiscoverVercel extends Command.Service<DiscoverVercel>()("integrations/DiscoverVercel", {
	args: { token: Schema.String, forTeam: Schema.NullOr(Schema.String) },
	success: VercelDiscoverResponse,
	error: Schema.String,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ token, forTeam }) =>
				client.integrations
					.vercelDiscover({
						payload:
							forTeam === null
								? new VercelDiscoverRequest({ token })
								: new VercelDiscoverRequest({ token, teamId: forTeam }),
					})
					.pipe(Effect.mapError(errorText("Vercel didn't accept this token.")))
		}),
	)
}

/** Connecting and a new token are the same write: the token, the team and what to forward; answers the team's name. */
export class ConnectVercel extends Command.Service<ConnectVercel>()("integrations/ConnectVercel", {
	args: {
		mode: Schema.Literals(["connect", "token"]),
		token: Schema.String,
		teamId: Schema.String,
		draft: VercelDraftSchema,
	},
	success: Schema.NullOr(Schema.String),
	error: Schema.String,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ mode, token, teamId, draft }) =>
				client.integrations
					.vercelConnect({ payload: new VercelConnectRequest({ token, teamId, ...draft }) })
					.pipe(
						Effect.mapBoth({
							onSuccess: (status) => status.team?.name ?? null,
							onFailure: errorText(
								mode === "token"
									? "Vercel didn't accept this token."
									: "Couldn't connect Vercel.",
							),
						}),
					)
		}),
	)
}

/** Saves what the drains forward and re-applies them on Vercel; an empty patch only re-applies. */
export class SaveVercelSettings extends Command.Service<SaveVercelSettings>()(
	"integrations/SaveVercelSettings",
	{ args: { request: VercelSettingsRequest }, error: Schema.String },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ request }) =>
				client.integrations
					.vercelSettings({ payload: request })
					.pipe(Effect.asVoid, Effect.mapError(errorText("Couldn't update the drains.")))
		}),
	)
}

/** Every layer the card's own writes need. */
export const vercelCardLayers = [DiscoverVercel.layer, ConnectVercel.layer, SaveVercelSettings.layer] as const
