// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Fleet's card on `/integrations?integration=fleet`, as `page/integrations/fleet`: a URL and token
 * form, then the server's identity and sync state, with Update token and Disconnect.
 */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { FleetConnectRequest, type FleetIntegrationStatus } from "@maple/domain/http"
import { displayError, isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import * as Field from "@maple/views/kit/Field"
import { Input } from "@maple/views/kit/Input"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Effect, Option, Schema } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import {
	connectRequestOf,
	FLEET_SETUP_COMMAND,
	fleetNameOf,
	hasExtraRole,
	licenseLabel,
} from "../../../../page/integrations/fleet/fleet"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { providerBrand } from "../../../../page/kit/providers"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import { CodeBlock } from "../../../kit/CodeBlock"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatusBadge } from "../../../kit/StatusBadge"
import { FleetStatus } from "../../../queries/integrations"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import {
	ConnectedIntegrationCard,
	DisconnectButton,
	IntegrationActions,
	IntegrationAlertNotice,
	IntegrationErrorNotice,
	IntegrationStatusCard,
} from "../detail/IntegrationCard"
import {
	canManageOf,
	disconnectStateOf,
	manageLockOf,
	type ProviderCardEvent,
	ProviderCardEvents,
	ProviderCardProps,
} from "../detail/provider-card"

const BRAND = providerBrand("fleet")

const FleetForm = Schema.Struct({
	url: Field.Model,
	token: Field.Model,
	isSubmitting: Schema.Boolean,
	/** The server's validation message, shown under the token field. */
	error: Schema.NullOr(Schema.String),
})
type FleetForm = typeof FleetForm.Type

const initForm = (url = ""): FleetForm => ({
	url: Field.init(url),
	token: Field.init(),
	isSubmitting: false,
	error: null,
})

export const FleetCardModel = Schema.Struct({
	form: FleetForm,
	/** Update token is open on a healthy connection (a rejected token shows the form anyway). */
	isReplacing: Schema.Boolean,
})
export type FleetCardModel = typeof FleetCardModel.Type

export const initFleetCard = (): FleetCardModel => ({ form: initForm(), isReplacing: false })

export const FleetCardMessage = UiSchema.TaggedEnum({
	ChangedUrl: { value: Schema.String },
	FocusedUrl: {},
	BlurredUrl: {},
	ChangedToken: { value: Schema.String },
	FocusedToken: {},
	BlurredToken: {},
	SubmittedConnect: {},
	SucceededConnect: { title: Schema.String, description: Schema.String },
	FailedConnect: { error: Schema.String },
	ClickedReplaceToken: {},
	ClickedReplaceCancel: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
})
export type FleetCardMessage = typeof FleetCardMessage.Type

/** What the server said: connected (its name), or why it refused the URL or token. */
const AnsweredConnected = Schema.TaggedStruct("Connected", { name: Schema.NullOr(Schema.String) })
const AnsweredRefused = Schema.TaggedStruct("Refused", { error: Schema.String })
const ConnectAnswer = Schema.Union([AnsweredConnected, AnsweredRefused])

/** Saves the URL and token once the server accepted them. */
export class ConnectFleet extends Command.Service<ConnectFleet>()("integrations/ConnectFleet", {
	args: { url: Schema.String, token: Schema.String },
	success: ConnectAnswer,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ url, token }) =>
				client.integrations.fleetConnect({ payload: new FleetConnectRequest({ url, token }) }).pipe(
					Effect.map((status) => AnsweredConnected.make({ name: fleetNameOf(status) })),
					Effect.catch((error) => {
						const presentation = displayError(error)
						return Effect.succeed(
							AnsweredRefused.make({
								error: isUnexpectedError(presentation)
									? "Couldn't connect Fleet."
									: presentation.message,
							}),
						)
					}),
				)
		}),
	)
}

const connectFleet = (url: string, token: string, mode: "connect" | "replace") =>
	ConnectFleet.make({ url, token }).pipe(
		Command.map((answer) =>
			answer._tag === "Refused"
				? FleetCardMessage.FailedConnect({ error: answer.error })
				: FleetCardMessage.SucceededConnect({
						title: mode === "replace" ? "Fleet token updated" : "Fleet connected",
						description:
							answer.name === null
								? "Its admin activity will show in the audit log."
								: `Admin activity from ${answer.name} will show in the audit log.`,
					}),
		),
	)

export const FleetCardDef = Html.component({
	name: "FleetCard",
	props: ProviderCardProps,
	model: FleetCardModel,
	message: FleetCardMessage,
	events: ProviderCardEvents,
	queries: {
		status: { query: FleetStatus, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof FleetCardDef.make>[0]
type Queries = Parameters<Parameters<typeof FleetCardDef.view>[0]>[0]["queries"]
type H = Html.H<FleetCardMessage>
type Props = ProviderCardProps

const statusOf = (queries: Queries): FleetIntegrationStatus | null => successOf(keyedOf(queries.status).data)

/**
 * The URL field as shown: a rejected token's form starts from the saved URL, as the Foldkit card
 * filled it when the status arrived.
 */
const urlOf = (form: FleetForm, status: FleetIntegrationStatus | null): Field.Model =>
	status !== null &&
	status.connected &&
	status.authFailed &&
	status.baseUrl !== null &&
	form.url.value === "" &&
	// Untouched since entry: once edited, the field keeps what the person left in it.
	form.url.initialValue === "" &&
	!form.url.isTouched &&
	!form.url.isFocused &&
	!form.isSubmitting
		? Field.init(status.baseUrl)
		: form.url

/** The form as shown and submitted. */
const formOf = (model: FleetCardModel, queries: Queries): FleetForm => ({
	...model.form,
	url: urlOf(model.form, statusOf(queries)),
})

const update: Impl["update"] = {
	ChangedUrl: ($, { value }) =>
		$.evolve({
			form: {
				...formOf($.model, $.queries),
				url: Field.changedValue(formOf($.model, $.queries).url, value),
			},
		}),
	FocusedUrl: ($) =>
		$.evolve({
			form: {
				...formOf($.model, $.queries),
				url: Field.focusedControl(formOf($.model, $.queries).url),
			},
		}),
	BlurredUrl: ($) =>
		$.evolve({
			form: {
				...formOf($.model, $.queries),
				url: Field.blurredControl(formOf($.model, $.queries).url),
			},
		}),
	ChangedToken: ($, { value }) =>
		$.evolve({ form: (form) => ({ ...form, token: Field.changedValue(form.token, value) }) }),
	FocusedToken: ($) => $.evolve({ form: (form) => ({ ...form, token: Field.focusedControl(form.token) }) }),
	BlurredToken: ($) => $.evolve({ form: (form) => ({ ...form, token: Field.blurredControl(form.token) }) }),
	SubmittedConnect: ($) => {
		const form = formOf($.model, $.queries)
		if (form.isSubmitting || !canManageOf($.props)) return $.model
		const status = statusOf($.queries)
		const mode = status !== null && status.connected ? "replace" : "connect"
		return Option.match(connectRequestOf(form), {
			onNone: () => $.model,
			onSome: (request) =>
				$.evolve({ form: { ...form, isSubmitting: true, error: null } }).run(
					connectFleet(request.url, request.token, mode),
				),
		})
	},
	// The toast, the form cleared and closed, and the status re-read.
	SucceededConnect: ($, { title, description }) =>
		$.evolve({ form: initForm(), isReplacing: false }).run(
			ShowToast.make({ type: "success", title, description }),
			RetryStatuses.make({ names: ["fleet"] }),
		),
	FailedConnect: ($, { error }) => $.evolve({ form: (form) => ({ ...form, isSubmitting: false, error }) }),
	ClickedReplaceToken: ($) =>
		$.evolve({ isReplacing: true, form: initForm(statusOf($.queries)?.baseUrl ?? "") }),
	ClickedReplaceCancel: ($) => $.evolve({ isReplacing: false, form: initForm() }),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "fleet" })),
}

const URL_IDS: Field.FieldIds = {
	control: "fleet-url",
	label: "fleet-url-label",
	error: "fleet-url-error",
	description: "fleet-url-description",
}
const TOKEN_IDS: Field.FieldIds = {
	control: "fleet-token",
	label: "fleet-token-label",
	error: "fleet-token-error",
	description: "fleet-token-description",
}

/** The URL and token fields; `replace` keeps the saved URL and offers Cancel. */
const FleetFormView = (
	h: H,
	form: FleetForm,
	options: Readonly<{ mode: "connect" | "replace"; canCancel: boolean }>,
) => {
	const isValid = Option.isSome(connectRequestOf(form))
	const hasError = !form.isSubmitting && form.error !== null
	const urlState = Field.stateOf(form.url, false)
	const tokenState = Field.stateOf(form.token, false)
	return h.form
		.class(vstackClass({ gap: "4", className: "w-full text-left" }))
		.on("submit", FleetCardMessage.SubmittedConnect())
		.children(
			Field.Field(h, { className: "items-stretch gap-2", state: urlState }).children(
				Field.FieldLabel(h, { ids: URL_IDS, state: urlState }).children("Fleet URL"),
				Input(h, { id: URL_IDS.control, type: "url", fieldState: urlState })
					.attrs({ autocomplete: "off", placeholder: "https://fleet.example.com" })
					.value(form.url.value)
					.on("input", ({ value }) => FleetCardMessage.ChangedUrl({ value }))
					.on("focus", FleetCardMessage.FocusedUrl())
					.on("blur", FleetCardMessage.BlurredUrl())
					.attr("aria-labelledby", URL_IDS.label),
			),
			Field.Field(h, { className: "items-stretch gap-2", state: tokenState }).children(
				Field.FieldLabel(h, { ids: TOKEN_IDS, state: tokenState }).children("API token"),
				Input(h, { id: TOKEN_IDS.control, type: "password", fieldState: tokenState })
					.attrs({ autocomplete: "off", placeholder: "Paste the API-only user's token" })
					.value(form.token.value)
					.on("input", ({ value }) => FleetCardMessage.ChangedToken({ value }))
					.on("focus", FleetCardMessage.FocusedToken())
					.on("blur", FleetCardMessage.BlurredToken())
					.attr("aria-labelledby", TOKEN_IDS.label),
				Field.FieldDescription(h, { ids: TOKEN_IDS, state: tokenState }).children(
					"Maple checks the token with your server before saving it.",
				),
			),
			// The server's answer can be about the address or the token, so it belongs to the form.
			hasError &&
				Alert(h, { variant: "crit", size: "sm" }).children(
					AlertDescription(h).children(form.error ?? ""),
				),
			HStack(h, { gap: "2", wrap: true }).children(
				Button(h, { type: "submit", isDisabled: !isValid, isLoading: form.isSubmitting }, [
					options.mode === "replace" ? "Update token" : "Connect",
				]),
				options.canCancel &&
					Button(h, { variant: "outline", isDisabled: form.isSubmitting }, ["Cancel"]).on(
						"click",
						FleetCardMessage.ClickedReplaceCancel(),
					),
			),
		)
}

/** How to make the API-only user Maple reads with. */
const SetupHelp = (h: H) =>
	VStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", as: "p" }).children(
			"Create an API-only user with the Observer role. With fleetctl, this prints the token:",
		),
		CodeBlock(h, {
			code: FLEET_SETUP_COMMAND,
			language: "fleetctl",
			lang: "bash",
			copyKey: "fleet-setup",
		}),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Or in Fleet, open Settings, then Users, then Add user, choose API-only user and give it the Observer role. Maple only reads from Fleet.",
		),
	)

const NotConnected = (h: H, props: Props, form: FleetForm) =>
	ConnectedIntegrationCard(h, {
		disconnect: null,
		brand: BRAND,
		title: "Connect Fleet",
		badge: null,
		summary: [
			"Bring your Fleet server's admin activity into the audit log, and its failing policies and vulnerable software into Security, Devices.",
		],
		body: canManageOf(props) ? [SetupHelp(h)] : [],
		actions: canManageOf(props)
			? FleetFormView(h, form, { mode: "connect", canCancel: false })
			: Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					manageLockOf(props) ?? "You can't connect integrations.",
				),
		contentGap: "gap-4",
	})

const Details = (h: H, props: Props, status: FleetIntegrationStatus) => {
	const time = (value: number) => RelativeTime(h, { value, nowMs: props.nowMs, timeZone: props.timeZone })
	return KeyValueList(h, { layout: "grid" }).children(
		status.baseUrl !== null && KeyValue(h, { label: "URL", mono: true }, [status.baseUrl]),
		status.serverVersion !== null &&
			KeyValue(h, { label: "Server version", mono: true }, [status.serverVersion]),
		status.licenseTier !== null && KeyValue(h, { label: "License" }, [licenseLabel(status.licenseTier)]),
		(status.apiUserName !== null || status.apiUserRole !== null) &&
			KeyValue(h, { label: "API user" }, [
				status.apiUserName ?? "Unknown",
				status.apiUserRole === null
					? null
					: Typography(h, { tone: "muted" }).children(` (${status.apiUserRole})`),
			]),
		status.connectedAt !== null && KeyValue(h, { label: "Connected" }, [time(status.connectedAt)]),
		KeyValue(h, { label: "Last synced" }, [
			status.lastSyncedAt !== null ? time(status.lastSyncedAt) : "Not yet",
		]),
	)
}

const Connected = (
	h: H,
	props: Props,
	model: FleetCardModel,
	form: FleetForm,
	status: FleetIntegrationStatus,
) => {
	const isManager = canManageOf(props)
	const name = fleetNameOf(status)
	const disconnect = DisconnectButton(h, {
		isPending: props.disconnect.isPending,
		onClick: FleetCardMessage.ClickedDisconnect(),
	})
	return ConnectedIntegrationCard(h, {
		disconnect: {
			provider: "fleet",
			...disconnectStateOf<FleetCardMessage>(props, {
				onClose: FleetCardMessage.ClosedDisconnect(),
				onConfirm: FleetCardMessage.ConfirmedDisconnect(),
			}),
		},
		brand: BRAND,
		title: name ?? "Fleet",
		badge: status.authFailed
			? Badge(h, { variant: "crit" }).children("Token rejected")
			: status.lastError !== null
				? Badge(h, { variant: "warn" }).children("Needs attention")
				: StatusBadge(h, "connected"),
		summary: [
			"Fleet",
			...(status.lastSyncedAt !== null
				? [
						" · ",
						RelativeTime(h, {
							value: status.lastSyncedAt,
							nowMs: props.nowMs,
							timeZone: props.timeZone,
							prefix: "synced",
						}),
					]
				: [" · waiting for the first sync"]),
		],
		notice: status.authFailed
			? IntegrationAlertNotice(
					h,
					isManager
						? "Fleet rejected the saved token, so syncing is paused. Save a new token to resume."
						: "Fleet rejected the saved token, so syncing is paused. An admin can save a new one.",
				)
			: status.lastError !== null
				? IntegrationErrorNotice(h, "Last error: ", status.lastError)
				: null,
		body: [
			Details(h, props, status),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Failing policies and vulnerable software are in ",
				TextLink(h, { href: hrefOf(AppRoute.SecurityDevices()) }).children("Security, Devices"),
				"; admin activity is in the ",
				TextLink(h, {
					href: hrefOf(AppRoute.SecurityAuditLog({ search: { provider: "fleet" } })),
				}).children("audit log"),
				".",
			),
			...(hasExtraRole(status)
				? [
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							`This token's user has the ${status.apiUserRole ?? ""} role. Maple only reads, so an API-only user with the Observer role is enough.`,
						),
					]
				: []),
		],
		actions: !isManager
			? null
			: status.authFailed
				? // A server that can no longer issue a token must still be removable.
					VStack(h, { gap: "3" }).children(
						FleetFormView(h, form, { mode: "replace", canCancel: false }),
						IntegrationActions(h, [disconnect]),
					)
				: model.isReplacing
					? FleetFormView(h, form, { mode: "replace", canCancel: true })
					: IntegrationActions(h, [
							Button(h, { size: "sm", variant: "outline" }, ["Update token"]).on(
								"click",
								FleetCardMessage.ClickedReplaceToken(),
							),
							disconnect,
						]),
		contentGap: "gap-3",
	})
}

const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	const form = formOf(model, queries)
	return IntegrationStatusCard(h, keyedOf(queries.status), {
		failureTitle: "Couldn't load the Fleet integration",
		onRetry: FleetCardMessage.ClickedRetry(),
		render: (status) =>
			status.connected ? Connected(h, props, model, form, status) : NotConnected(h, props, form),
	})
}

export const fleetCardImpl: Impl = { init: ($) => $.set(initFleetCard()), update, view }

export const FleetCard = FleetCardDef.make(fleetCardImpl)

export const mountFleetCard = <M>(
	h: Html.H<M>,
	props: Props,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => FleetCard(h, { key: "fleet-card", props, onEmit: onEvent })
