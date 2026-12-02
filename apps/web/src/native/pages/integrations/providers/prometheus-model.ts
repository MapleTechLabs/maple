// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Prometheus and WarpStream's card state, messages, reads and writes, as `page/integrations/prometheus`
 * and its update: the selected target's checks (a query re-read every 10 s), probes, the enable
 * switch, the edit dialog and the delete confirmation.
 */
import { FlowSpec } from "../../sources/connect/flow"
import { Command, Query, UiSchema } from "@effect/ui"
import { ScrapeTargetId } from "@maple/domain/http"
import {
	type V2ScrapeTarget,
	V2ScrapeTargetCheck,
	V2ScrapeTargetCreateParams,
	V2ScrapeTargetUpdateParams,
} from "@maple/domain/http/v2"
import { encodeJson } from "@maple/views/data/request-key"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Effect, Schema, String as Str } from "effect"
import { AuthType, FormFieldName } from "../../../../page/integrations/prometheus-form-field"
import { hostnameOf, SavePayload } from "../../../../page/integrations/prometheus"
import { isFormValid, parsedInterval } from "../../../../page/integrations/update-prometheus"
import { MapleApiV2Client } from "../../../../platform/api-clients"

export { AuthType, FormFieldName } from "../../../../page/integrations/prometheus-form-field"
export { hostnameOf } from "../../../../page/integrations/prometheus"
export { isFormValid, parsedInterval } from "../../../../page/integrations/update-prometheus"

export const ScrapeForm = Schema.Struct({
	name: Field.Model,
	serviceName: Field.Model,
	url: Field.Model,
	interval: Field.Model,
	authType: AuthType,
	token: Field.Model,
	username: Field.Model,
	password: Field.Model,
})
export type ScrapeForm = typeof ScrapeForm.Type

export const emptyForm = (): ScrapeForm => ({
	name: Field.init(),
	serviceName: Field.init(),
	url: Field.init(),
	interval: Field.init("15"),
	authType: "none",
	token: Field.init(),
	username: Field.init(),
	password: Field.init(),
})

/** The edit dialog's form on a target's saved values (its credentials stay blank). */
export const formOfTarget = (target: V2ScrapeTarget): ScrapeForm => ({
	...emptyForm(),
	name: Field.init(target.name),
	serviceName: Field.init(target.service_name ?? ""),
	url: Field.init(target.url),
	interval: Field.init(String(target.scrape_interval_seconds)),
	authType: target.auth_type === "bearer" || target.auth_type === "basic" ? target.auth_type : "none",
})

/** A probe's answer in this visit: `error` is the scrape's failure, or the call's own. */
export const ProbeOutcome = Schema.Struct({ success: Schema.Boolean, error: Schema.NullOr(Schema.String) })

export const PrometheusCardModel = Schema.Struct({
	selectedId: Schema.NullOr(ScrapeTargetId),
	isFormOpen: Schema.Boolean,
	editingId: Schema.NullOr(ScrapeTargetId),
	form: ScrapeForm,
	isSaving: Schema.Boolean,
	isDeleteOpen: Schema.Boolean,
	deleteId: Schema.NullOr(ScrapeTargetId),
	isDeleting: Schema.Boolean,
	/** The targets a probe or an enable toggle is in flight for. */
	probing: Schema.Array(ScrapeTargetId),
	toggling: Schema.Array(ScrapeTargetId),
	/** The last probe per target id. */
	probes: Schema.Record(Schema.String, ProbeOutcome),
})
export type PrometheusCardModel = typeof PrometheusCardModel.Type

export const initPrometheusCard = (): PrometheusCardModel => ({
	selectedId: null,
	isFormOpen: false,
	editingId: null,
	form: emptyForm(),
	isSaving: false,
	isDeleteOpen: false,
	deleteId: null,
	isDeleting: false,
	probing: [],
	toggling: [],
	probes: {},
})

const Failure = Schema.NullOr(LoadFailure)

export const PrometheusCardMessage = UiSchema.TaggedEnum({
	ClickedTarget: { id: ScrapeTargetId },
	/** The target list every 30 s, the selected target's checks every 10 s. */
	TickedTargetsRefresh: {},
	TickedChecksRefresh: {},
	ClickedProbe: { id: ScrapeTargetId },
	CompletedProbe: {
		id: ScrapeTargetId,
		failure: Failure,
		success: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	},
	ClickedToggleTarget: { id: ScrapeTargetId },
	CompletedToggle: { id: ScrapeTargetId, failure: Failure },
	ClickedEditTarget: { id: ScrapeTargetId },
	ClickedDeleteTarget: { id: ScrapeTargetId },
	/** A row menu's pick: `edit` or `delete`. */
	PickedTargetAction: { id: ScrapeTargetId, value: Schema.String },
	ClosedForm: {},
	ChangedField: { field: FormFieldName, value: Schema.String },
	FocusedField: { field: FormFieldName },
	BlurredField: { field: FormFieldName },
	PickedAuthType: { value: Schema.String },
	SubmittedTargetForm: {},
	CompletedSave: { isEdit: Schema.Boolean, id: Schema.NullOr(ScrapeTargetId), failure: Failure },
	ClosedDelete: {},
	ConfirmedTargetDelete: {},
	CompletedTargetDelete: { id: ScrapeTargetId, failure: Failure },
	ClickedRetry: {},
	/** `/sources/new`: where the flow stands, each time it changes. */
	ReportedFlow: { spec: FlowSpec },
})
export type PrometheusCardMessage = typeof PrometheusCardMessage.Type

/** The selected target's latest 20 checks. */
export class ScrapeTargetChecks extends Query.Service<ScrapeTargetChecks>()(
	"maple/IntegrationsScrapeTargetChecks",
	{
		args: { orgId: Schema.String, id: ScrapeTargetId },
		success: Schema.Array(V2ScrapeTargetCheck),
		error: LoadFailure,
		staleTime: "10 seconds",
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.scrapeTargets
					.listChecks({ params: { id }, query: { limit: 20 } })
					.pipe(
						Effect.mapBoth({ onSuccess: (response) => response.data, onFailure: toLoadFailure }),
					)
		}),
	)
}

/** The 10 s re-read of the selected target's checks. */
export class RefreshScrapeChecks extends Command.Service<RefreshScrapeChecks>()(
	"integrations/RefreshScrapeChecks",
	{ args: {}, invalidates: () => [ScrapeTargetChecks] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A scrape now: the scrape's own verdict, or the call's failure. */
export class ProbeScrapeTarget extends Command.Service<ProbeScrapeTarget>()(
	"integrations/ProbeScrapeTarget",
	{
		args: { id: ScrapeTargetId },
		success: ProbeOutcome,
		error: LoadFailure,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.scrapeTargets.probe({ params: { id } }).pipe(
					Effect.mapBoth({
						onSuccess: (result) => ({ success: result.success, error: result.last_scrape_error }),
						onFailure: toLoadFailure,
					}),
				)
		}),
	)
}

export class ToggleScrapeTarget extends Command.Service<ToggleScrapeTarget>()(
	"integrations/ToggleScrapeTarget",
	{ args: { id: ScrapeTargetId, enabled: Schema.Boolean }, error: LoadFailure },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id, enabled }) =>
				Schema.decodeEffect(V2ScrapeTargetUpdateParams)({ enabled }).pipe(
					Effect.flatMap((payload) => client.scrapeTargets.update({ params: { id }, payload })),
					Effect.asVoid,
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

export class DeleteScrapeTarget extends Command.Service<DeleteScrapeTarget>()(
	"integrations/DeleteScrapeTarget",
	{ args: { id: ScrapeTargetId }, error: LoadFailure },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.scrapeTargets
					.delete({ params: { id } })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** Creates or updates a target; answers its id. `auth_credentials` only when entered. */
export class SaveScrapeTarget extends Command.Service<SaveScrapeTarget>()("integrations/SaveScrapeTarget", {
	args: { editingId: Schema.NullOr(ScrapeTargetId), payload: SavePayload },
	success: ScrapeTargetId,
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ editingId, payload }) => {
				const { auth_credentials: credentials, ...base } = payload
				const raw = credentials === undefined ? base : { ...base, auth_credentials: credentials }
				const saved =
					editingId !== null
						? Schema.decodeEffect(V2ScrapeTargetUpdateParams)(raw).pipe(
								Effect.flatMap((update) =>
									client.scrapeTargets.update({
										params: { id: editingId },
										payload: update,
									}),
								),
								Effect.as(editingId),
							)
						: Schema.decodeEffect(V2ScrapeTargetCreateParams)(raw).pipe(
								Effect.flatMap((create) => client.scrapeTargets.create({ payload: create })),
								Effect.map((created) => created.id),
							)
				return Effect.mapError(saved, toLoadFailure)
			}
		}),
	)
}

/** Every layer the card's own reads and writes need. */
export const prometheusCardLayers = [
	ScrapeTargetChecks.layer,
	RefreshScrapeChecks.layer,
	ProbeScrapeTarget.layer,
	ToggleScrapeTarget.layer,
	DeleteScrapeTarget.layer,
	SaveScrapeTarget.layer,
] as const

const credentialsOf = (form: ScrapeForm): string | null => {
	if (form.authType === "bearer")
		return Str.trim(form.token.value) === "" ? null : encodeJson({ token: Str.trim(form.token.value) })
	if (form.authType === "basic")
		return Str.trim(form.username.value) === "" && Str.trim(form.password.value) === ""
			? null
			: encodeJson({ username: Str.trim(form.username.value), password: Str.trim(form.password.value) })
	return null
}

/** A blank name falls back to the URL's host. */
export const withDefaultName = (form: ScrapeForm): ScrapeForm =>
	Str.trim(form.name.value) === "" && Str.trim(form.url.value) !== ""
		? { ...form, name: Field.init(hostnameOf(Str.trim(form.url.value))) }
		: form

/** The form's payload, or null while it is not valid. */
export const payloadOf = (form: ScrapeForm): SavePayload | null => {
	const interval = parsedInterval(form)
	if (!isFormValid(form) || interval === null) return null
	const credentials = credentialsOf(form)
	const serviceName = Str.trim(form.serviceName.value)
	return {
		name: Str.trim(form.name.value),
		scrape_interval_seconds: interval,
		service_name: serviceName === "" ? null : serviceName,
		url: Str.trim(form.url.value),
		auth_type: form.authType,
		auth_credentials: credentials ?? undefined,
	}
}
