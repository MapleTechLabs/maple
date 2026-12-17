import { SupabaseProjectRef } from "@maple/primitives"
import { Effect, Schema } from "effect"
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

/** The hub's status read for Supabase, shared with the sidebar. */
export const SUPABASE_STATUS_READ = {
	name: "LoadIntegrationsSupabaseStatus",
	read: (refresh: boolean) =>
		Effect.flatMap(IntegrationStatuses, (statuses) => statuses.supabase({ refresh })),
}
