// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Each ported provider's card, by module id (every chat connector shares `chat`), and the layers
 * their writes need. Adding a provider is its module plus one line here; a provider not listed yet
 * is still the Foldkit page's (the route stays Foldkit until every one is here).
 */
import type { Html } from "@effect/ui/html"
import { Array as Arr, Option, Record as Rec, String as Str } from "effect"
import type { IntegrationId } from "../../../../page/integrations/catalog"
import { mountChatCard } from "../providers/chat"
import { chatCardLayers } from "../providers/chat-commands"
import { ConnectFleet, mountFleetCard } from "../providers/fleet"
import { mountRailwayCard, railwayCardLayers } from "../providers/railway"
import { mountSupabaseCard, supabaseCardLayers } from "../providers/supabase"
import { mountLinearCard, SaveLinearFeatures } from "../providers/linear"
import { mountPlanetscaleCard } from "../providers/planetscale"
import { planetscaleCardLayers } from "../providers/planetscale-model"
import { mountPrometheusCard } from "../providers/prometheus"
import { prometheusCardLayers } from "../providers/prometheus-model"
import {
	mountSearchConsoleCard,
	PrimeSearchConsole,
	RetrySearchConsoleSites,
	SaveSearchConsoleSites,
} from "../providers/search-console"
import { SearchConsoleSites } from "../../../queries/integrations"
import type { ProviderCardEvent, ProviderCardProps } from "./provider-card"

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
}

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
] as const

/** The module id a page id mounts: every chat connector's page is the chat module's. */
export const moduleIdOf = (integration: IntegrationId): string =>
	Str.startsWith("chat-")(integration) ? "chat" : integration

/** The integration's card, or `None` while its provider is not ported. */
const mountOf = (integration: IntegrationId) =>
	Option.map(
		Arr.findFirst(Rec.toEntries(PROVIDER_CARDS), ([id]) => id === moduleIdOf(integration)),
		([, mount]) => mount,
	)

export const mountProviderCard = <M>(
	h: Html.H<M>,
	integration: IntegrationId,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M,
) => Option.map(mountOf(integration), (mount) => mount(h, props, onEvent))

/** Whether the integration's card is ported. */
export const isPorted = (integration: IntegrationId): boolean => Option.isSome(mountOf(integration))
