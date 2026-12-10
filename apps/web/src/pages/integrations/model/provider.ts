import { type Effect } from "effect"
import type * as Keyed from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { Resources } from "../../../platform/resources"
import type { PageContext } from "../../../page-context"
import type { IntegrationId } from "./catalog"
import type { Statuses } from "./model"
import type { CardStatus, IntegrationOverview } from "./overview"

// One provider's part of `/integrations` and `/sources/new` as a self-contained module: it owns a
// sub-model and sub-message, and the hub mounts it (`provider-modules.ts`) and delegates to it.

/** What a provider sees of the hub when it updates: its status read, the clock, the shown card. */
export type ProviderEnv<S> = Readonly<{
	status: Keyed.Keyed<S, LoadFailure>
	nowMs: number
	/** The page shows this provider's card or flow. */
	isShown: boolean
	/** The viewer holds `integrations:manage`; false until the session's grants are read. */
	canManage: boolean
	/** The integration the page shows, if any. */
	integration: IntegrationId | null
	/** A connect popup attempt is out, for any provider. */
	isConnecting: boolean
	context: PageContext
}>

/** What a header badge or catalog row reads besides its status: the row's id, the clock, every read. */
export type StatusContext = Readonly<{ id: IntegrationId; nowMs: number; statuses: Statuses }>

/** A provider's status read and what the header badge and catalog row read from it. */
export type ProviderSummary<S> = Readonly<{
	/** Names the module; `MODULE_OF` (`provider-modules.ts`) routes page ids to it. */
	id: string
	/** The status read the hub keeps for the provider (`Statuses`), shared with the sidebar and headers. */
	statusRead: Readonly<{
		/** The read's Command name. */
		name: string
		read: (refresh: boolean) => Effect.Effect<S, unknown, Resources>
	}>
	/** The header badge; `null` while loading. */
	cardStatus: (status: Keyed.Keyed<S, LoadFailure>, context: StatusContext) => CardStatus | null
	/** The catalog row's overview. */
	overview: (status: Keyed.Keyed<S, LoadFailure>, context: StatusContext) => IntegrationOverview
}>
