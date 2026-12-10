import { SupabaseProjectRef } from "@maple/primitives"
import { Effect, Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SupabaseProjectRow } from "../model"
import { IntegrationStatuses } from "../../../../../data/integration-statuses"

export const SupabaseSwitchKind = Schema.Literals(["metrics", "logs", "drain"])

export type SupabaseSwitchKind = typeof SupabaseSwitchKind.Type

/** A switch flip the server has not confirmed: shown in place of the status until the re-read lands. */
export const PendingSupabaseSwitch = Schema.Struct({
	ref: SupabaseProjectRef,
	kind: SupabaseSwitchKind,
	enabled: Schema.Boolean,
	/** The write succeeded; the entry waits for the status re-read that carries it. */
	isSaved: Schema.Boolean,
})

export type PendingSupabaseSwitch = typeof PendingSupabaseSwitch.Type

export const SupabaseCardModel = Schema.Struct({
	isSyncing: Schema.Boolean,
	/** At most one per project: a project's switches lock while its write and re-read are in flight. */
	pending: Schema.Array(PendingSupabaseSwitch),
	/** The last hour's metrics rows, for each project's health and "Last data". */
	metrics: KeyedSchema(Schema.Array(SupabaseProjectRow), LoadFailure),
})

export type SupabaseCardModel = typeof SupabaseCardModel.Type

/** The hub's status read for Supabase, shared with the sidebar. */
export const SUPABASE_STATUS_READ = {
	name: "LoadIntegrationsSupabaseStatus",
	read: (refresh: boolean) =>
		Effect.flatMap(IntegrationStatuses, (statuses) => statuses.supabase({ refresh })),
}
