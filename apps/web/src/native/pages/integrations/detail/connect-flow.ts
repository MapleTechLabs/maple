/**
 * The OAuth connect flow's state changes on the detail page, as `page/integrations/update-connect`:
 * each step answers the next state and what to do (re-read a status, toast, track, navigate), which
 * the page runs as Commands. The popup itself is `ConnectWindow`'s.
 */
import { GithubInstallationSelection } from "@maple/domain/http"
import { Array as Arr, Schema } from "effect"
import type { IntegrationId } from "../../../../page/integrations/catalog"
import {
	type ConnectAttempt,
	type ConnectModel,
	ConnectProvider,
	initConnect,
	PROVIDERS,
} from "../../../../page/integrations/connect"
import type { StatusName } from "../../../../page/integrations/message"
import type { OAuthReturnOutcome } from "../../../../page/integrations/oauth-return"
import { DISCONNECTS } from "../../../../page/integrations/disconnect"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { chatSearchOf, hrefOfSearch } from "../../../../page/integrations/update"

export const DetailState = Schema.Struct({
	/** The OAuth popup flow of the page's integration. */
	connect: Schema.Struct({
		attempts: Schema.Number,
		active: Schema.NullOr(
			Schema.Struct({
				provider: ConnectProvider,
				attempt: Schema.Number,
				githubMode: Schema.optionalKey(Schema.Literal("install")),
			}),
		),
		isStarting: Schema.Boolean,
		isClosed: Schema.Boolean,
	}),
	/** The shared disconnect confirmation (one integration shows at a time). */
	disconnect: Schema.Struct({ open: Schema.Boolean, isPending: Schema.Boolean }),
	/** Successful connects per provider, direct or relayed: a card watches its own to react. */
	connected: Schema.Record(Schema.String, Schema.Number),
	/**
	 * GitHub's account picker: the accounts an authorization found, and the one whose connect is in
	 * flight. A choice in flight blocks every new connect, which would race it.
	 */
	picker: Schema.Struct({
		selection: Schema.NullOr(GithubInstallationSelection),
		selecting: Schema.NullOr(Schema.String),
	}),
})
export type DetailState = typeof DetailState.Type

export const initDetail = (): DetailState => ({
	connect: initConnect(),
	disconnect: { open: false, isPending: false },
	connected: {},
	picker: { selection: null, selecting: null },
})

/** What a step asks the page to do, in order. */
export type DetailEffect =
	| Readonly<{ _tag: "Refresh"; names: ReadonlyArray<StatusName> }>
	| Readonly<{ _tag: "Toast"; type: "success" | "error" | "warning"; title: string; description: string }>
	| Readonly<{
			_tag: "Track"
			event: "integration_connected" | "integration_disconnected"
			provider: string
	  }>
	| Readonly<{ _tag: "Navigate"; url: string; isReplace: boolean }>
	| Readonly<{ _tag: "Disconnect"; integration: string }>
	| Readonly<{ _tag: "SelectInstallation"; state: string; installationId: string }>

export type DetailStep = Readonly<{ state: DetailState; effects: ReadonlyArray<DetailEffect> }>

const STATUS_OF = {
	cloudflare: "cloudflare",
	linear: "linear",
	github: "github",
	planetscale: "planetscale",
	supabase: "supabase",
	"google-search-console": "searchConsole",
} satisfies { readonly [K in ConnectProvider]: StatusName }

const CONNECTED_TITLE = {
	cloudflare: "Cloudflare account connected",
	linear: "Linear connected",
	github: "GitHub connected",
	planetscale: null,
	supabase: "Supabase connected",
	"google-search-console": "Google Search Console connected",
} satisfies { readonly [K in ConnectProvider]: string | null }

const none = (state: DetailState): DetailStep => ({ state, effects: [] })

const withPicker = (state: DetailState, picker: Partial<DetailState["picker"]>): DetailState => ({
	...state,
	picker: { ...state.picker, ...picker },
})

const withConnect = (state: DetailState, connect: Partial<ConnectModel>): DetailState => ({
	...state,
	connect: { ...state.connect, ...connect },
})

const toast = (type: "success" | "error", title: string, description = ""): DetailEffect => ({
	_tag: "Toast",
	type,
	title,
	description,
})

/** Re-reads the provider's status (PlanetScale's start re-reads its inventory too). */
const refresh = (provider: ConnectProvider): DetailEffect => ({
	_tag: "Refresh",
	names: provider === "planetscale" ? ["planetscale", "planetscaleDatabases"] : [STATUS_OF[provider]],
})

const isCurrent = (state: DetailState, attempt: number): ConnectAttempt | null => {
	const active = state.connect.active
	return active !== null && active.attempt === attempt ? active : null
}

/** A connect of `provider` succeeded: its card hears it through `connected`. */
const bumped = (state: DetailState, provider: ConnectProvider): DetailState => ({
	...state,
	connected: { ...state.connected, [provider]: (state.connected[provider] ?? 0) + 1 },
})

/** The header or card Connect: a new popup attempt for the page's provider. */
export const clickedConnect = (
	state: DetailState,
	integration: IntegrationId | null,
	canManage: boolean,
	githubMode?: "install",
): DetailStep => {
	if (
		!Schema.is(ConnectProvider)(integration) ||
		state.connect.isStarting ||
		state.picker.selecting !== null
	)
		return none(state)
	if ((integration === "linear" || integration === "google-search-console") && !canManage)
		return none(state)
	const attempt = state.connect.attempts + 1
	const active = { provider: integration, attempt }
	return none(
		withConnect(state, {
			attempts: attempt,
			active: integration === "github" && githubMode !== undefined ? { ...active, githubMode } : active,
			isStarting: true,
			isClosed: false,
		}),
	)
}

/**
 * The popup is out, not at the click: a blocked popup or a failed start keeps state. GitHub's popup
 * replaces the account choice it would answer, so a blocked one keeps the verified picker.
 */
export const succeededStart = (state: DetailState, attempt: number): DetailStep => {
	const active = isCurrent(state, attempt)
	if (active === null) return none(state)
	const opened = withConnect(state, { isStarting: false })
	return {
		state: active.provider === "github" ? withPicker(opened, { selection: null }) : opened,
		effects: [refresh(active.provider)],
	}
}

export const failedStart = (
	state: DetailState,
	attempt: number,
	title: string,
	description: string,
): DetailStep =>
	isCurrent(state, attempt) === null
		? none(state)
		: {
				state: withConnect(state, { isStarting: false, active: null }),
				effects: [toast("error", title, description)],
			}

export const blockedPopup = (state: DetailState, attempt: number): DetailStep => {
	const active = isCurrent(state, attempt)
	return active === null
		? none(state)
		: {
				state: withConnect(state, { isStarting: false, active: null }),
				effects: [
					toast(
						"error",
						`Your browser blocked the ${PROVIDERS[active.provider].label} window`,
						"Allow pop-ups for this site, then try connecting again.",
					),
					refresh(active.provider),
				],
			}
}

export const polled = (state: DetailState, attempt: number): DetailStep => {
	const active = isCurrent(state, attempt)
	return active === null ? none(state) : { state, effects: [refresh(active.provider)] }
}

/** The popup closed: re-read the status; a provider with a grace keeps the attempt open a while. */
export const closedPopup = (state: DetailState, attempt: number): DetailStep => {
	const active = isCurrent(state, attempt)
	if (active === null) return none(state)
	const hasGrace = PROVIDERS[active.provider].closeGraceMs > 0
	return {
		state: hasGrace ? withConnect(state, { isClosed: true }) : withConnect(state, { active: null }),
		effects: [refresh(active.provider)],
	}
}

export const endedGrace = (state: DetailState, attempt: number): DetailStep =>
	isCurrent(state, attempt) === null
		? none(state)
		: none(withConnect(state, { active: null, isClosed: false }))

/** The callback page's verdict; a success is `integration_connected`. */
export const receivedCallback = (
	state: DetailState,
	provider: ConnectProvider,
	status: string,
	message: string | null,
	github?: GithubInstallationSelection,
): DetailStep => {
	// An authorization that found accounts (GitHub's): the attempt ends on the picker.
	if (status === "success" && github !== undefined && provider === "github")
		return none(
			withPicker(withConnect(state, { active: null, isStarting: false, isClosed: false }), {
				selection: github,
				selecting: null,
			}),
		)
	if (status === "success") {
		const title = CONNECTED_TITLE[provider]
		return {
			state: bumped(state, provider),
			effects: [
				{ _tag: "Track", event: "integration_connected", provider },
				...(title === null ? [] : [toast("success", title)]),
				refresh(provider),
			],
		}
	}
	if (status !== "error") return none(state)
	const failed = toast("error", message ?? `${PROVIDERS[provider].label} connection failed`)
	return {
		state:
			provider === "github"
				? withConnect(state, { active: null, isStarting: false, isClosed: false })
				: state,
		effects: provider === "cloudflare" ? [failed, refresh(provider)] : [failed],
	}
}

/**
 * Another tab finished this return (its popup lost the opener): the status re-reads here and the
 * attempt ends. That tab already tracked it.
 */
export const receivedRelay = (
	state: DetailState,
	provider: ConnectProvider,
	status: string,
	message: string,
	github?: GithubInstallationSelection,
): DetailStep => {
	// An authorization that found accounts: the picker, same as a direct callback.
	if (status === "success" && github !== undefined && provider === "github")
		return receivedCallback(state, provider, status, message, github)
	const ended =
		state.connect.active?.provider === provider
			? withConnect(state, { active: null, isClosed: false })
			: state
	if (status === "success") {
		const title = CONNECTED_TITLE[provider]
		return {
			state: bumped(ended, provider),
			effects: [...(title === null ? [] : [toast("success", title)]), refresh(provider)],
		}
	}
	if (status !== "error") return none(ended)
	return {
		state: ended,
		effects: [
			toast("error", message === "" ? `${PROVIDERS[provider].label} connection failed` : message),
			refresh(provider),
		],
	}
}

/**
 * The provider return this page was opened with, finished: a chat flow reports through its search
 * params and re-reads the connectors, a popup whose opener took a success waits to close, and
 * anything else reports here.
 */
export const completedOAuthReturn = (state: DetailState, outcome: OAuthReturnOutcome | null): DetailStep => {
	if (outcome === null) return none(state)
	const chat = outcome.chat
	if (chat !== null)
		return {
			state,
			effects: [
				{ _tag: "Refresh", names: ["chat"] },
				{ _tag: "Navigate", url: hrefOfSearch(chatSearchOf(outcome, chat)), isReplace: true },
			],
		}
	if (outcome.provider === null || (outcome.isHandedOff && outcome.status === "success")) return none(state)
	return receivedCallback(state, outcome.provider, outcome.status, outcome.message, outcome.github)
}

/** A picker account's Connect: one choice at a time, only from the shown selection. */
export const clickedInstallation = (state: DetailState, installationId: string): DetailStep => {
	const selection = state.picker.selection
	if (
		selection === null ||
		state.picker.selecting !== null ||
		!Arr.some(selection.installations, (choice) => choice.id === installationId)
	)
		return none(state)
	return {
		state: withPicker(state, { selecting: installationId }),
		effects: [{ _tag: "SelectInstallation", state: selection.state, installationId }],
	}
}

/** The choice answered: the picker closes; a success is `integration_connected`. */
export const completedInstallation = (
	state: DetailState,
	selectionState: string,
	installationId: string,
	failure: LoadFailure | null,
): DetailStep => {
	if (state.picker.selection?.state !== selectionState || state.picker.selecting !== installationId)
		return none(state)
	const settled = withPicker(state, { selection: null, selecting: null })
	if (failure !== null)
		return {
			state: settled,
			effects: [
				toast(
					"error",
					"Couldn't connect GitHub",
					`${failure.message} Click Connect GitHub to retry.`,
				),
			],
		}
	return {
		state: bumped(settled, "github"),
		effects: [
			{ _tag: "Track", event: "integration_connected", provider: "github" },
			toast("success", "GitHub connected"),
			refresh("github"),
		],
	}
}

/** The steps' effects in order, the last state. */
export const chainSteps = (
	state: DetailState,
	steps: ReadonlyArray<(state: DetailState) => DetailStep>,
): DetailStep =>
	Arr.reduce(steps, none(state), (done, next) => {
		const step = next(done.state)
		return { state: step.state, effects: [...done.effects, ...step.effects] }
	})

const withDisconnect = (state: DetailState, disconnect: Partial<DetailState["disconnect"]>): DetailState => ({
	...state,
	disconnect: { ...state.disconnect, ...disconnect },
})

export const clickedDisconnect = (state: DetailState): DetailStep =>
	none(withDisconnect(state, { open: true }))

/** Escape or Cancel; a disconnect in flight keeps the dialog open until it answers. */
export const closedDisconnect = (state: DetailState): DetailStep =>
	none(state.disconnect.isPending ? state : withDisconnect(state, { open: false }))

/**
 * The dialog stays open, its confirm pending, until `completedDisconnect` closes it. `integration`
 * is the `DISCONNECTS` key (`cloudflare-multi` for every Cloudflare account at once).
 */
export const confirmedDisconnect = (state: DetailState, integration: string | null): DetailStep =>
	integration === null || state.disconnect.isPending
		? none(state)
		: {
				state: withDisconnect(state, { isPending: true }),
				effects: [{ _tag: "Disconnect", integration }],
			}

/** The disconnect answered with the `DISCONNECTS` key its toast and re-reads come from. */
export const completedDisconnect = (
	state: DetailState,
	integration: string,
	failure: LoadFailure | null,
): DetailStep => {
	const closed = withDisconnect(state, { open: false, isPending: false })
	const spec = DISCONNECTS.get(integration)
	if (spec === undefined) return none(closed)
	if (failure !== null)
		return {
			state: closed,
			effects: [{ _tag: "Toast", type: "error", title: spec.error, description: failure.message }],
		}
	return {
		state: closed,
		effects: [
			{
				_tag: "Toast",
				type: spec.successType ?? "success",
				title: spec.success,
				description: spec.successDescription ?? "",
			},
			{
				_tag: "Track",
				event: "integration_disconnected",
				provider: integration === "cloudflare-multi" ? "cloudflare" : integration,
			},
			...(spec.refresh.length === 0 ? [] : [{ _tag: "Refresh" as const, names: spec.refresh }]),
		],
	}
}
