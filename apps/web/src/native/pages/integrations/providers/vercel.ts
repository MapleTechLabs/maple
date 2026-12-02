// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Vercel's card on `/integrations?integration=vercel`, as `page/infra-integrations/vercel/integration`:
 * a team token, the drains it creates and the configure dialog (connect, Configure, a new token).
 * While a fresh connection settles the status is re-read every 15 s.
 */
import { Command, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { VercelConnectRequest, VercelDiscoverRequest, VercelSettingsRequest } from "@maple/domain/http"
import * as Field from "@maple/views/kit/Field"
import { focusRadio } from "@maple/views/kit/RadioGroup"
import { Array as Arr, Clock, Option, Schema, Stream } from "effect"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import {
	isVercelSettling,
	VERCEL_SETTLING_REFRESH_MS,
} from "../../../../page/infra-integrations/vercel/integration/vercel"
import {
	DEFAULT_VERCEL_DRAFT,
	draftOf,
	draftProblem,
	VERCEL_SAMPLING_RATES,
} from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import { ShowToast } from "../../../app-requests"
import { VercelStatus } from "../../../queries/integrations"
import {
	canManageOf,
	type ProviderCardEvent,
	ProviderCardEvents,
	ProviderCardProps,
} from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import {
	ConnectVercel,
	DiscoverVercel,
	initVercelCard,
	initVercelConfigure,
	SaveVercelSettings,
	settingsChange,
	type VercelConfigure,
	VercelCardMessage as Msg,
	VercelCardModel,
} from "./vercel-model"
import { vercelCardView } from "./vercel-view"

export { VercelCardMessage } from "./vercel-model"

export const VercelCardDef = Html.component({
	name: "VercelCard",
	props: ProviderCardProps,
	model: VercelCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: { status: { query: VercelStatus, args: ({ props }) => ({ orgId: props.orgId }) } },
})

type Impl = Parameters<typeof VercelCardDef.make>[0]
type Queries = Parameters<Parameters<typeof VercelCardDef.view>[0]>[0]["queries"]
type Step = Parameters<Extract<Impl["update"], { readonly ClickedReapply: unknown }>["ClickedReapply"]>[0]

const statusOf = (queries: Queries) => successOf(keyedOf(queries.status).data) ?? null

const decodeToken = Schema.decodeUnknownOption(VercelDiscoverRequest)
const decodeConnect = Schema.decodeUnknownOption(VercelConnectRequest)

const reread = RetryStatuses.make({ names: ["vercel"] })

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const isBusy = (configure: VercelConfigure) => configure.isLookingUp || configure.isSaving

/** The dialog's state patched, while it is open. */
const withConfigure = ($: Step, patch: (configure: VercelConfigure) => Partial<VercelConfigure>) =>
	$.model.configure === null
		? $
		: $.evolve({ configure: { ...$.model.configure, ...patch($.model.configure) } })

type Draft = VercelConfigure["draft"]

const withDraft = ($: Step, patch: (draft: Draft) => Partial<Draft>) =>
	withConfigure($, (configure) => ({ draft: { ...configure.draft, ...patch(configure.draft) } }))

const discover = (token: string, forTeam: string | null) =>
	DiscoverVercel.make({ token, forTeam }).pipe(
		Command.match({
			onSuccess: (response) => Msg.CompletedDiscover({ forTeam, response, error: null }),
			onFailure: (error) => Msg.CompletedDiscover({ forTeam, response: null, error }),
		}),
	)

const connect = (mode: "connect" | "token", token: string, teamId: string, draft: Draft) =>
	ConnectVercel.make({ mode, token, teamId, draft }).pipe(
		Command.match({
			onSuccess: (teamName) => Msg.CompletedConnect({ mode, teamName, error: null }),
			onFailure: (error) => Msg.CompletedConnect({ mode, teamName: null, error }),
		}),
	)

const saveSettings = (request: VercelSettingsRequest, done: (error: string | null) => Msg) =>
	SaveVercelSettings.make({ request }).pipe(
		Command.match({ onSuccess: () => done(null), onFailure: (error) => done(error) }),
	)

/** Connecting looks the token up; a new token for the team is saved with what the drains forward. */
const submittedToken = ($: Step) => {
	const configure = $.model.configure
	if (configure === null || isBusy(configure)) return $
	return Option.match(decodeToken({ token: configure.token.value }), {
		onNone: () => $,
		onSome: ({ token }) => {
			const status = statusOf($.queries)
			const team = status?.team ?? null
			if (configure.target === "token")
				return status === null || team === null
					? $
					: withConfigure($, () => ({ isSaving: true, error: null })).run(
							connect("token", token, team.id, draftOf(status)),
						)
			return withConfigure($, () => ({ isLookingUp: true, error: null })).run(discover(token, null))
		},
	})
}

/** Saving what changed: the status re-reads with the toast. */
const save = ($: Step) => {
	const configure = $.model.configure
	const status = statusOf($.queries)
	if (configure === null || status === null || configure.isSaving) return $
	return withConfigure($, () => ({ isSaving: true, error: null })).run(
		saveSettings(new VercelSettingsRequest(settingsChange(status, configure.draft).patch), (error) =>
			Msg.CompletedSave({ error }),
		),
	)
}

const update: Impl["update"] = {
	TickedSettle: ($, { nowMs }) => $.evolve({ clockMs: nowMs }).run(reread),
	ClickedReapply: ($) =>
		$.model.isReapplying || !canManageOf($.props)
			? $
			: $.evolve({ isReapplying: true }).run(
					saveSettings(new VercelSettingsRequest({}), (error) => Msg.CompletedReapply({ error })),
				),
	CompletedReapply: ($, { error }) =>
		error === null
			? $.evolve({ isReapplying: false }).run(toast("success", "Drains re-applied on Vercel"), reread)
			: $.evolve({ isReapplying: false }).run(toast("error", "Couldn't re-apply the drains", error)),
	ClickedConfigure: ($, { target }) =>
		canManageOf($.props) ? $.evolve({ configure: initVercelConfigure(target, statusOf($.queries)) }) : $,
	// The X, Escape and Cancel close the dialog outright, except while a request is out.
	ClosedConfigure: ($) =>
		$.model.configure === null || isBusy($.model.configure) ? $ : $.evolve({ configure: null }),
	ChangedToken: ($, { value }) => withConfigure($, (c) => ({ token: Field.changedValue(c.token, value) })),
	FocusedToken: ($) => withConfigure($, (c) => ({ token: Field.focusedControl(c.token) })),
	BlurredToken: ($) => withConfigure($, (c) => ({ token: Field.blurredControl(c.token) })),
	SubmittedToken: submittedToken,
	// The team is the asked one, or the only one. A fresh lookup starts from the default settings;
	// re-picking a team after Back keeps them, minus projects the new team doesn't have.
	CompletedDiscover: ($, { forTeam, response, error }) => {
		if (error !== null || response === null)
			return withConfigure($, () => ({ isLookingUp: false, error }))
		const teams = response.teams
		const team = forTeam ?? (teams.length === 1 ? (teams[0]?.id ?? null) : null)
		const kept = forTeam === null ? null : ($.model.configure?.draft ?? null)
		const ids = new Set(Arr.map(response.projects, (project) => project.id))
		const draft =
			kept === null
				? DEFAULT_VERCEL_DRAFT
				: { ...kept, projectIds: Arr.filter(kept.projectIds, (id) => ids.has(id)) }
		return withConfigure($, () => ({
			isLookingUp: false,
			teams,
			team,
			...(team === null
				? {
						projects: null,
						error:
							teams.length === 0
								? "This token can't see any team. Create it with a team scope."
								: null,
					}
				: { projects: response.projects, draft, projectQuery: "", error: null }),
		}))
	},
	PickedTeam: ($, { id }) => withConfigure($, () => ({ team: id })),
	MovedTeam: ($, { id, itemId }) =>
		withConfigure($, () => ({ team: id })).run(focusRadio(itemId, Msg.FocusedTeam())),
	FocusedTeam: ($) => $,
	SubmittedTeam: ($) => {
		const configure = $.model.configure
		if (configure === null || configure.team === null || isBusy(configure)) return $
		const teamId = configure.team
		return Option.match(decodeToken({ token: configure.token.value }), {
			onNone: () => $,
			onSome: ({ token }) =>
				withConfigure($, () => ({ isLookingUp: true, error: null })).run(discover(token, teamId)),
		})
	},
	// From the settings step to the team step (several teams) or the token; from the team step to the token.
	ClickedConfigureBack: ($) =>
		withConfigure($, (configure) =>
			isBusy(configure)
				? {}
				: configure.projects !== null && (configure.teams?.length ?? 0) > 1
					? { projects: null, error: null }
					: { teams: null, team: null, projects: null, error: null },
		),
	ToggledSignal: ($, { signal }) => withDraft($, (draft) => ({ [signal]: !draft[signal] })),
	ChangedScope: ($, { scope }) => withDraft($, () => ({ projectScope: scope })),
	ToggledProject: ($, { id }) =>
		withDraft($, (draft) => ({
			projectIds: draft.projectIds.includes(id)
				? Arr.filter(draft.projectIds, (other) => other !== id)
				: [...draft.projectIds, id],
		})),
	ChangedProjectQuery: ($, { value }) => withConfigure($, () => ({ projectQuery: value })),
	ChangedSampling: ($, { value }) =>
		Option.match(
			Arr.findFirst(VERCEL_SAMPLING_RATES, (rate) => String(rate) === value),
			{ onNone: () => $, onSome: (rate) => withDraft($, () => ({ samplingRate: rate })) },
		),
	SubmittedConnect: ($) => {
		const configure = $.model.configure
		const teamId = configure?.team ?? null
		if (
			configure === null ||
			teamId === null ||
			isBusy(configure) ||
			draftProblem(configure.draft) !== null
		)
			return $
		return Option.match(decodeConnect({ token: configure.token.value, teamId, ...configure.draft }), {
			onNone: () => $,
			onSome: (request) =>
				withConfigure($, () => ({ isSaving: true, error: null })).run(
					connect("connect", request.token, request.teamId, configure.draft),
				),
		})
	},
	// A refusal stays in the dialog; a connection closes it, toasts and re-reads the status.
	CompletedConnect: ($, { mode, teamName, error }) =>
		error !== null
			? withConfigure($, () => ({ isSaving: false, error }))
			: $.evolve({ configure: null }).run(
					mode === "token"
						? toast("success", "Vercel token updated")
						: toast(
								"success",
								`Connected ${teamName ?? "Vercel"}`,
								"Vercel starts delivering within a minute.",
							),
					reread,
				),
	// Forwarding less asks first; anything else applies on Vercel at once.
	ClickedSave: ($) => {
		const configure = $.model.configure
		const status = statusOf($.queries)
		if (configure === null || status === null || configure.isSaving) return $
		const change = settingsChange(status, configure.draft)
		if (!change.isChanged || change.problem !== null) return $
		return change.stops.length > 0 ? withConfigure($, () => ({ isConfirmOpen: true })) : save($)
	},
	ClosedConfirm: ($) =>
		withConfigure($, (configure) => (configure.isSaving ? {} : { isConfirmOpen: false })),
	ConfirmedSave: save,
	// A save closes the dialog, or shows Vercel's refusal in it.
	CompletedSave: ($, { error }) =>
		error !== null
			? withConfigure($, () => ({ isSaving: false, error, isConfirmOpen: false }))
			: $.evolve({ configure: null }).run(toast("success", "Drains updated on Vercel"), reread),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "vercel" })),
}

export const vercelCardImpl: Impl = {
	init: ($) => $.set(initVercelCard()),
	update,
	subscriptions: ($) => {
		const status = statusOf($.queries)
		const settling = status !== null && isVercelSettling(status, $.model.clockMs ?? $.props.nowMs)
		return [
			Subscription.make("vercel-settle", settling, (active) =>
				active
					? Stream.tick(`${VERCEL_SETTLING_REFRESH_MS} millis`).pipe(
							Stream.drop(1),
							Stream.mapEffect(() => Clock.currentTimeMillis),
							Stream.map((nowMs) => Msg.TickedSettle({ nowMs })),
						)
					: Stream.empty,
			),
		]
	},
	view: (h, model) =>
		vercelCardView(h, h.props, model, keyedOf(h.queries.status), model.clockMs ?? h.props.nowMs),
}

export const VercelCard = VercelCardDef.make(vercelCardImpl)

export const mountVercelCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => VercelCard(h, { key: "vercel-card", props, onEmit: onEvent })
