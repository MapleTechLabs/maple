// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Each ported provider's card, by module id (every chat connector shares `chat`), and the layers
 * their writes need. Adding a provider is its module plus one line here; a provider not listed yet
 * is still the Foldkit page's (the route stays Foldkit until every one is here).
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Array as Arr, type Layer, Option, Record as Rec, String as Str } from "effect"
import { integrationQueryLayers } from "../../../queries/integrations"
import { ConnectWindow } from "./connect-window"
import {
	CompleteOAuthReturn,
	DisconnectIntegration,
	SelectGithubInstallation,
	TrackIntegration,
} from "./detail-commands"
import type { IntegrationId } from "../../../../page/integrations/catalog"
import { mountAwsCard } from "../providers/aws"
import { awsCardLayers } from "../providers/aws-model"
import { mountChatCard } from "../providers/chat"
import { mountCloudflareCard } from "../providers/cloudflare"
import { CloudflareHeaderActions } from "../providers/cloudflare-header"
import { cloudflareCardLayers } from "../providers/cloudflare-model"
import { chatCardLayers } from "../providers/chat-commands"
import { ConnectFleet, mountFleetCard } from "../providers/fleet"
import { mountGcpCard } from "../providers/gcp"
import { gcpHeaderSlots } from "../providers/gcp-header"
import { gcpCardLayers } from "../providers/gcp-queries"
import { mountGithubCard } from "../providers/github"
import { githubCardLayers } from "../providers/github-model"
import { mountRailwayCard, railwayCardLayers } from "../providers/railway"
import { mountSupabaseCard, supabaseCardLayers } from "../providers/supabase"
import { mountLinearCard, SaveLinearFeatures } from "../providers/linear"
import { mountPlanetscaleCard } from "../providers/planetscale"
import { planetscaleCardLayers } from "../providers/planetscale-model"
import { mountPrometheusCard } from "../providers/prometheus"
import { mountVercelCard } from "../providers/vercel"
import { SyncVercel, vercelHeaderSlots } from "../providers/vercel-header"
import { vercelCardLayers } from "../providers/vercel-model"
import { prometheusCardLayers } from "../providers/prometheus-model"
import {
	mountSearchConsoleCard,
	PrimeSearchConsole,
	RetrySearchConsoleSites,
	SaveSearchConsoleSites,
} from "../providers/search-console"
import { SearchConsoleSites } from "../../../queries/integrations"
import type { Statuses } from "../../../../page/integrations/model"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import type * as Policy from "@maple/domain/policy"
import type { ShowToast } from "../../../app-requests"
import type { RetryStatuses } from "../hub-messages"
import type { HeaderSlots } from "./IntegrationHeader"
import type { HeaderActionsInputs, ProviderCardEvent, ProviderCardProps } from "./provider-card"

/** A ported provider's card, mounted in a parent's view. */
type CardMount = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => View.Child<M, ProviderCardServices>

export const PROVIDER_CARDS = {
	chat: mountChatCard,
	railway: mountRailwayCard,
	linear: mountLinearCard,
	fleet: mountFleetCard,
	"google-search-console": mountSearchConsoleCard,
	supabase: mountSupabaseCard,
	prometheus: mountPrometheusCard,
	warpstream: mountPrometheusCard,
	planetscale: mountPlanetscaleCard,
	vercel: mountVercelCard,
	github: mountGithubCard,
	cloudflare: mountCloudflareCard,
	aws: mountAwsCard,
	gcp: mountGcpCard,
} satisfies Readonly<Record<string, CardMount>>

/** Every layer the ported cards' own writes need. */
export const providerCardLayers = [
	SaveLinearFeatures.layer,
	ConnectFleet.layer,
	SearchConsoleSites.layer,
	SaveSearchConsoleSites.layer,
	PrimeSearchConsole.layer,
	RetrySearchConsoleSites.layer,
	...chatCardLayers,
	...railwayCardLayers,
	...supabaseCardLayers,
	...prometheusCardLayers,
	...planetscaleCardLayers,
	...vercelCardLayers,
	...awsCardLayers,
	SyncVercel.layer,
	...githubCardLayers,
	...cloudflareCardLayers,
	...gcpCardLayers,
] as const

/**
 * What the ported cards need provided: their own writes', the status reads and the integration
 * commands the detail page shares. Typed, so a page mounting a card names what it requires.
 */
export type ProviderCardServices =
	| Layer.Success<(typeof providerCardLayers)[number]>
	| Layer.Success<(typeof integrationQueryLayers)[number]>
	| ConnectWindow
	| DisconnectIntegration
	| CompleteOAuthReturn
	| TrackIntegration
	| SelectGithubInstallation
	| RetryStatuses
	| ShowToast

/** The module id a page id mounts: every chat connector's page is the chat module's. */
export const moduleIdOf = (integration: IntegrationId): string =>
	Str.startsWith("chat-")(integration) ? "chat" : integration

/** The integration's card, or `None` while its provider is not ported. */
const mountOf = (integration: IntegrationId): Option.Option<CardMount> =>
	Option.map(
		Arr.findFirst(Rec.toEntries(PROVIDER_CARDS), ([id]) => id === moduleIdOf(integration)),
		([, mount]) => mount,
	)

export const mountProviderCard = <M>(
	h: Html.H<M>,
	integration: IntegrationId,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => Option.map(mountOf(integration), (mount) => mount(h, props, onEvent))

/** Whether the integration's card is ported. */
export const isPorted = (integration: IntegrationId): boolean => Option.isSome(mountOf(integration))

/** What the ported providers' header slots need provided (Vercel's Sync now). */
export type ProviderHeaderServices = SyncVercel | ShowToast | RetryStatuses

export type HeaderSlotInputs = Readonly<{
	statuses: Statuses
	nowMs: number
	timeZone: string
	grants: ReadonlyArray<Policy.Permission>
}>

/** A ported provider's own header slots (a status line, actions beside Connect); none for the rest. */
export const providerHeaderSlots = <M>(
	h: Html.H<M>,
	integration: IntegrationId,
	inputs: HeaderSlotInputs,
): HeaderSlots<M, ProviderHeaderServices> =>
	integration === "vercel"
		? vercelHeaderSlots(h, { ...inputs, status: successOf(inputs.statuses.vercel.data) ?? null })
		: integration === "gcp"
			? gcpHeaderSlots(h, { nowMs: inputs.nowMs, status: successOf(inputs.statuses.gcp.data) ?? null })
			: {}

/** A provider's own header actions while connected (Reconnect, Disconnect), by module id. */
export const PROVIDER_HEADER_ACTIONS = {
	cloudflare: <M>(h: Html.H<M>, inputs: HeaderActionsInputs<M>) =>
		CloudflareHeaderActions(h, { ...inputs, status: inputs.statuses.cloudflare }),
}

/** The integration's header actions, or `None` when its provider has none. */
export const headerActionsOf = <M>(
	h: Html.H<M>,
	integration: IntegrationId,
	inputs: HeaderActionsInputs<M>,
) =>
	Option.map(
		Arr.findFirst(Rec.toEntries(PROVIDER_HEADER_ACTIONS), ([id]) => id === moduleIdOf(integration)),
		([, actions]) => actions(h, inputs),
	)
