import type { GithubInstallationSelection } from "@maple/domain/http"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { Command as FoldkitCommand } from "foldkit"
import * as AsyncData from "@maple/views/data/async-data"
import type { Html, HtmlBuilder } from "foldkit/html"
import type * as Keyed from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { type PageContext, PageOutMessage, type PageReturn } from "../contract"
import { RAILWAY } from "../infra-integrations/railway/integration/railway-provider"
import { SUPABASE } from "../infra-integrations/supabase/integration/supabase-provider"
import * as Dialog from "@maple/views/ui/dialog"
import type { ProviderId } from "../kit/providers"
import { type ChatIntegrationId, type IntegrationId, integrationOfSearch } from "./catalog"
import { SEARCH_CONSOLE } from "./search-console-provider"
import { LINEAR } from "./linear-provider"
import { VERCEL } from "../infra-integrations/vercel/integration/vercel-provider"
import { PLANETSCALE } from "../infra-integrations/planetscale/integration/planetscale-provider"
import { CLOUDFLARE } from "../infra-integrations/cloudflare/integration/cloudflare-provider"
import { CHAT } from "./chat-provider"
import { FLEET } from "./fleet/fleet-provider"
import { GITHUB } from "./github-provider"
import { PROMETHEUS } from "./prometheus-provider"
import { AWS } from "../infra-integrations/aws/integration/aws-provider"
import { GCP } from "../infra-integrations/gcp/integration/gcp-provider"
import { ReadClock, TrackConnected, TrackDisconnected } from "./command"
import type { FlowContext, FlowSpec, FlowStage } from "./flow"
import { Message } from "./message"
import { canManage, type Model, type Statuses } from "./model"
import type { CardStatus, IntegrationOverview } from "./overview"
import type {
	HubRequest,
	ProviderEnv,
	ProviderModule,
	ProviderUpdate,
	StatusAnswer,
	StatusContext,
} from "./provider"
import { chain, requestStatus } from "./update-status"

// The provider modules the hub delegates to, each mounted on its Model slot and Message wrapper.

type Return = PageReturn<Model, Message>

type Mount<K extends keyof Statuses, S, M, Msg> = Readonly<{
	module: ProviderModule<S, M, Msg>
	/** The module's status read: its slot in `Statuses`. */
	statusName: K
	/** That same slot; typed so a slot other than `statusName`'s does not compile. */
	slot: (statuses: Statuses) => Statuses[K] & Keyed.Keyed<S, LoadFailure>
	get: (model: Model) => M
	set: (model: Model, sub: M) => Model
	toHub: (message: Msg) => Message
}>

/** A mounted module as the hub sees it: its types closed over, so every provider fits one list. */
export type MountedProvider = Readonly<{
	id: string
	onEnter: (model: Model, context: PageContext) => Return
	onSession: (model: Model, context: PageContext) => Return
	onClock: (model: Model, context: PageContext) => Return
	onConnectStart: (model: Model, context: PageContext) => Return
	blocksConnect: (model: Model) => boolean
	onConnectOpened: (model: Model, context: PageContext) => Return
	/** `null`: the module takes no account choice. */
	onConnectPayload:
		| ((model: Model, context: PageContext, payload: GithubInstallationSelection) => Return)
		| null
	onConnected: (model: Model, context: PageContext) => Return
	onRelayedConnect: (model: Model, context: PageContext) => Return
	replacesConnectedRead: boolean
	/** `null`: the hub re-reads the status. */
	onPopupClosed: ((model: Model, context: PageContext) => Return) | null
	onDisconnected: (model: Model, context: PageContext) => Return
	/** `null`: the hub's own disconnect runs. */
	onConfirmDisconnect: ((model: Model, context: PageContext) => Return) | null
	isDisconnecting: (model: Model) => boolean
	tickers: ReadonlyArray<
		Readonly<{
			everyMs: number
			fast: Readonly<{ everyMs: number; ticks: number }> | null
			isActive: (model: Model) => boolean
			/** `null` while inactive; a change restarts the ticks. */
			dependency: (model: Model) => string | null
			tick: Message
		}>
	>
	delayed: Readonly<{
		afterMs: number
		versionOf: (model: Model) => number | null
		fire: (version: number) => ReadonlyArray<Message>
	}> | null
	card: (
		h: HtmlBuilder<Message>,
		model: Model,
		timeZone: string,
		focusId: string | null,
		integration: IntegrationId,
	) => ReadonlyArray<Html>
	headerActions: ((h: HtmlBuilder<Message>, model: Model) => ReadonlyArray<Html>) | null
	headerStatus: ((h: HtmlBuilder<Message>, model: Model, timeZone: string) => Html | undefined) | null
	/** `null`: the generic flow. */
	flow: ((model: Model, integration: IntegrationId, context: FlowContext) => FlowSpec) | null
	flowView:
		| ((
				h: HtmlBuilder<Message>,
				model: Model,
				stage: FlowStage,
				timeZone: string,
				integration: IntegrationId,
		  ) => Html)
		| null
	cardStatus: (statuses: Statuses, context: Omit<StatusContext, "statuses">) => CardStatus | null
	overview: (statuses: Statuses, context: Omit<StatusContext, "statuses">) => IntegrationOverview
}>

/** The page shows one of the module's ids: `MODULE_OF` points that id at it. */
const isShownIn = <S, M, Msg>(model: Model, module: ProviderModule<S, M, Msg>): boolean => {
	const shown = integrationOfSearch(model.search.integration)
	return shown !== null && providerModuleOf(shown).id === module.id
}

/** A step of the page's shared disconnect dialog. */
export const withDisconnectDialog = (
	model: Model,
	step: ReturnType<typeof Dialog.update>,
): Return & { readonly commands: NonNullable<Return["commands"]> } => ({
	model: { ...model, disconnect: { ...model.disconnect, dialog: step.model } },
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotDisconnectDialogMessage({ message }),
	),
})

const applyRequest =
	(statusName: keyof Statuses, context: PageContext, request: HubRequest) =>
	(model: Model): Return => {
		switch (request._tag) {
			case "ReadStatus":
				return requestStatus(model, context, request.name ?? statusName, request.mode)
			case "Toast":
				return {
					model,
					outMessage: PageOutMessage.RequestedToast({
						type: request.type,
						title: request.title,
						description: request.description,
					}),
				}
			case "ReadClock":
				return { model, commands: [ReadClock()] }
			case "SetClock":
				return { model: { ...model, nowMs: request.nowMs } }
			case "OpenDisconnect":
				return withDisconnectDialog(model, Dialog.open(model.disconnect.dialog))
			case "CloseDisconnect":
				return withDisconnectDialog(model, Dialog.close(model.disconnect.dialog))
			case "TrackDisconnected":
				return { model, commands: [TrackDisconnected({ provider: request.provider })] }
			case "TrackConnected":
				return { model, commands: [TrackConnected({ provider: request.provider })] }
			case "Navigate":
				return {
					model,
					outMessage: PageOutMessage.RequestedNavigation({ url: request.url, isReplace: false }),
				}
		}
	}

/** Runs one module step on its slot: its hub requests first, in order, then its own Commands. */
const run = <K extends keyof Statuses, S, M, Msg>(
	mount: Mount<K, S, M, Msg>,
	model: Model,
	context: PageContext,
	step: (sub: M, env: ProviderEnv<S>) => ProviderUpdate<M, Msg, S>,
): Return => {
	const env: ProviderEnv<S> = {
		status: mount.slot(model.statuses),
		nowMs: model.nowMs,
		isShown: isShownIn(model, mount.module),
		canManage: canManage(model),
		integration: integrationOfSearch(model.search.integration),
		isConnecting: model.connect.active !== null,
		context,
	}
	const result = step(mount.get(model), env)
	// An unchanged sub-model keeps the Model, as a no-op update did before.
	const stepped = result.model === mount.get(model) ? model : mount.set(model, result.model)
	const patch = result.status
	const slot = env.status
	const patched: Model =
		patch === undefined
			? stepped
			: {
					...stepped,
					statuses: {
						...stepped.statuses,
						[mount.statusName]: { ...slot, data: AsyncData.map(slot.data, patch) },
					},
				}
	const requested = chain(
		patched,
		Arr.map(result.requests ?? [], (request) => applyRequest(mount.statusName, context, request)),
	)
	return {
		...requested,
		commands: [
			...(requested.commands ?? []),
			...FoldkitCommand.mapMessages(result.commands ?? [], mount.toHub),
		],
	}
}

const mount = <K extends keyof Statuses, S, M, Msg>(
	spec: Mount<K, S, M, Msg>,
): MountedProvider & {
	/** The module's sub-model at entry. */
	readonly initial: () => M
	readonly update: (model: Model, message: Msg, context: PageContext) => Return
	/** The hub accepted the module's status read into its slot. */
	readonly onStatus: (model: Model, context: PageContext, answer: StatusAnswer<S>) => Return
} => {
	const { module } = spec
	const hook =
		(step: ((sub: M, env: ProviderEnv<S>) => ProviderUpdate<M, Msg, S>) | undefined) =>
		(model: Model, context: PageContext): Return =>
			step === undefined ? { model } : run(spec, model, context, step)
	const isDisconnecting = module.isDisconnecting
	const blocksConnect = module.blocksConnect
	const onConnectPayload = module.onConnectPayload
	const delayed = module.delayed
	return {
		id: module.id,
		initial: module.init,
		update: (model, message, context) =>
			run(spec, model, context, (sub, env) => module.update(sub, message, env)),
		onEnter: hook(module.onEnter),
		onSession: hook(module.onSession),
		onClock: hook(module.onClock),
		onConnectStart: hook(module.onConnectStart),
		blocksConnect: (model) => blocksConnect !== undefined && blocksConnect(spec.get(model)),
		onConnectOpened: hook(module.onConnectOpened),
		onConnectPayload:
			onConnectPayload === undefined
				? null
				: (model, context, payload) =>
						run(spec, model, context, (sub, env) => onConnectPayload(sub, payload, env)),
		onConnected: hook(module.onConnected),
		onRelayedConnect: hook(module.onRelayedConnect),
		replacesConnectedRead: module.replacesConnectedRead === true,
		onPopupClosed: module.onPopupClosed === undefined ? null : hook(module.onPopupClosed),
		onDisconnected: hook(module.onDisconnected),
		onConfirmDisconnect:
			module.onConfirmDisconnect === undefined ? null : hook(module.onConfirmDisconnect),
		isDisconnecting: (model) => isDisconnecting !== undefined && isDisconnecting(spec.get(model)),
		onStatus: (model, context, answer) => {
			const onStatus = module.onStatus
			return onStatus === undefined
				? { model }
				: run(spec, model, context, (sub, env) => onStatus(sub, env, answer))
		},
		tickers: Arr.map(module.subscriptions ?? [], (subscription) => {
			const isActive = (model: Model) =>
				subscription.isActive(spec.get(model), {
					status: spec.slot(model.statuses),
					nowMs: model.nowMs,
					isShown: isShownIn(model, module),
					canManage: canManage(model),
					integration: integrationOfSearch(model.search.integration),
					isConnecting: model.connect.active !== null,
				})
			const restartKey = subscription.restartKey
			return {
				everyMs: subscription.everyMs,
				fast: subscription.fast ?? null,
				isActive,
				dependency: (model: Model) =>
					isActive(model) ? (restartKey === undefined ? "" : restartKey(spec.get(model))) : null,
				tick: spec.toHub(subscription.tick),
			}
		}),
		delayed:
			delayed === undefined
				? null
				: {
						afterMs: delayed.afterMs,
						versionOf: (model) => delayed.versionOf(spec.get(model)),
						fire: (version) => Arr.map(delayed.fire(version), spec.toHub),
					},
		card: module.card,
		headerActions: module.headerActions ?? null,
		headerStatus: module.headerStatus ?? null,
		flow: module.flow ?? null,
		flowView: module.flowView ?? null,
		cardStatus: (statuses, context) => module.cardStatus(spec.slot(statuses), { ...context, statuses }),
		overview: (statuses, context) => module.overview(spec.slot(statuses), { ...context, statuses }),
	}
}

export const RAILWAY_PROVIDER = mount({
	module: RAILWAY,
	statusName: "railway",
	slot: (statuses) => statuses.railway,
	get: (model) => model.railwayCard,
	set: (model, railwayCard) => ({ ...model, railwayCard }),
	toHub: (message) => Message.GotRailwayMessage({ message }),
})

export const SUPABASE_PROVIDER = mount({
	module: SUPABASE,
	statusName: "supabase",
	slot: (statuses) => statuses.supabase,
	get: (model) => model.supabaseCard,
	set: (model, supabaseCard) => ({ ...model, supabaseCard }),
	toHub: (message) => Message.GotSupabaseMessage({ message }),
})

export const SEARCH_CONSOLE_PROVIDER = mount({
	module: SEARCH_CONSOLE,
	statusName: "searchConsole",
	slot: (statuses) => statuses.searchConsole,
	get: (model) => model.searchConsoleCard,
	set: (model, searchConsoleCard) => ({ ...model, searchConsoleCard }),
	toHub: (message) => Message.GotSearchConsoleMessage({ message }),
})

export const LINEAR_PROVIDER = mount({
	module: LINEAR,
	statusName: "linear",
	slot: (statuses) => statuses.linear,
	get: (model) => model.linearCard,
	set: (model, linearCard) => ({ ...model, linearCard }),
	toHub: (message) => Message.GotLinearMessage({ message }),
})

export const CHAT_PROVIDER = mount({
	module: CHAT,
	statusName: "chat",
	slot: (statuses) => statuses.chat,
	get: (model) => model.chatCard,
	set: (model, chatCard) => ({ ...model, chatCard }),
	toHub: (message) => Message.GotChatMessage({ message }),
})

export const VERCEL_PROVIDER = mount({
	module: VERCEL,
	statusName: "vercel",
	slot: (statuses) => statuses.vercel,
	get: (model) => model.vercelCard,
	set: (model, vercelCard) => ({ ...model, vercelCard }),
	toHub: (message) => Message.GotVercelMessage({ message }),
})

export const PLANETSCALE_PROVIDER = mount({
	module: PLANETSCALE,
	statusName: "planetscale",
	slot: (statuses) => statuses.planetscale,
	get: (model) => model.planetscaleCard,
	set: (model, planetscaleCard) => ({ ...model, planetscaleCard }),
	toHub: (message) => Message.GotPlanetscaleMessage({ message }),
})

export const CLOUDFLARE_PROVIDER = mount({
	module: CLOUDFLARE,
	statusName: "cloudflare",
	slot: (statuses) => statuses.cloudflare,
	get: (model) => model.cloudflareCard,
	set: (model, cloudflareCard) => ({ ...model, cloudflareCard }),
	toHub: (message) => Message.GotCloudflareMessage({ message }),
})

export const FLEET_PROVIDER = mount({
	module: FLEET,
	statusName: "fleet",
	slot: (statuses) => statuses.fleet,
	get: (model) => model.fleetCard,
	set: (model, fleetCard) => ({ ...model, fleetCard }),
	toHub: (message) => Message.GotFleetMessage({ message }),
})

export const GITHUB_PROVIDER = mount({
	module: GITHUB,
	statusName: "github",
	slot: (statuses) => statuses.github,
	get: (model) => model.githubCard,
	set: (model, githubCard) => ({ ...model, githubCard }),
	toHub: (message) => Message.GotGithubMessage({ message }),
})

export const PROMETHEUS_PROVIDER = mount({
	module: PROMETHEUS,
	statusName: "scrapeTargets",
	slot: (statuses) => statuses.scrapeTargets,
	get: (model) => model.prometheusCard,
	set: (model, prometheusCard) => ({ ...model, prometheusCard }),
	toHub: (message) => Message.GotPrometheusMessage({ message }),
})

export const AWS_PROVIDER = mount({
	module: AWS,
	statusName: "aws",
	slot: (statuses) => statuses.aws,
	get: (model) => model.awsCard,
	set: (model, awsCard) => ({ ...model, awsCard }),
	toHub: (message) => Message.GotAwsMessage({ message }),
})

export const GCP_PROVIDER = mount({
	module: GCP,
	statusName: "gcp",
	slot: (statuses) => statuses.gcp,
	get: (model) => model.gcpCard,
	set: (model, gcpCard) => ({ ...model, gcpCard }),
	toHub: (message) => Message.GotGcpMessage({ message }),
})

/**
 * Each page id's module, in hook order; `chat` serves every `chat-<connector>` page. A
 * `ProviderId` without a module here does not compile.
 */
const MODULE_OF = {
	railway: RAILWAY_PROVIDER,
	supabase: SUPABASE_PROVIDER,
	"google-search-console": SEARCH_CONSOLE_PROVIDER,
	linear: LINEAR_PROVIDER,
	chat: CHAT_PROVIDER,
	vercel: VERCEL_PROVIDER,
	planetscale: PLANETSCALE_PROVIDER,
	cloudflare: CLOUDFLARE_PROVIDER,
	fleet: FLEET_PROVIDER,
	github: GITHUB_PROVIDER,
	prometheus: PROMETHEUS_PROVIDER,
	warpstream: PROMETHEUS_PROVIDER,
	aws: AWS_PROVIDER,
	gcp: GCP_PROVIDER,
} satisfies { readonly [K in ProviderId | "chat"]: MountedProvider }

/** Every module once, in `MODULE_OF`'s order. */
export const PROVIDER_MODULES: ReadonlyArray<MountedProvider> = Arr.dedupeWith(
	Rec.values(MODULE_OF),
	(a, b) => a === b,
)

const isChatIntegration = (id: IntegrationId): id is ChatIntegrationId => Str.startsWith("chat-")(id)

export const providerModuleOf = (id: IntegrationId): MountedProvider =>
	MODULE_OF[isChatIntegration(id) ? "chat" : id]

/** Runs one hook on every module, in order. */
export const everyProvider = (
	model: Model,
	step: (provider: MountedProvider) => (model: Model) => Return,
): Return => chain(model, Arr.map(PROVIDER_MODULES, step))
