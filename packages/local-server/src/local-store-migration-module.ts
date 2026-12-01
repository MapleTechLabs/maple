// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import type { Effect } from "effect"
import type { Chdb } from "./chdb"
import type { MigrationError } from "./local-store-migrations/errors"
import type { LocalSchemaIdentity } from "./schema-identity"
import type { MigrationPhase, MigrationStepJournalSchema } from "./local-store-migrations/journal-schema"

/** Coordinator-owned transaction phases. Modules may report progress, but
 * only the coordinator advances this top-level state machine. The union is
 * derived from the journal schema so the persisted form and the in-memory type
 * cannot drift. */
export type { MigrationPhase }

export type StateDisposition =
	| "preserve-exact"
	| "copy-transform"
	| "rebuild-complete"
	| "rebuild-within-retention-horizon"
	| "retain-as-legacy-rollback-only"
	| "invalidate"
	| "discard-with-confirmation"
	| "unsupported"

export interface MigrationOperation {
	readonly id: string
	readonly description: string
	readonly requiresQuiescence: boolean
	/** Optional human-facing phase hint; the coordinator does not trust it for
	 * transaction transitions. */
	readonly phase?: Exclude<MigrationPhase, "failed" | "promoted">
}

export interface StateDispositionEntry {
	readonly name: string
	readonly classification: "authoritative" | "derived" | "ephemeral" | "operational" | "unknown"
	readonly disposition: StateDisposition
	readonly guarantee: string
	readonly preservationInterval?: string
	readonly sourceRetentionDays?: number
	readonly targetRetentionDays?: number
}

/** The persisted binding for one edge in a migration chain. The identities
 * are copied into the journal so a later build cannot reinterpret an old
 * step through its current-schema constant. */
export type MigrationStepJournal = typeof MigrationStepJournalSchema.Type

/** The chDB surface a migration module may touch; tests can hand in a fake. */
export type MigrationDb = Pick<Chdb, "query" | "exec">

export interface MigrationDbOptions {
	readonly schemaSql?: string
	readonly bootstrapSchema?: boolean
}

export interface MigrationStepUpdate {
	readonly state?: unknown
	readonly progress?: unknown
}

/** Generic services supplied by the coordinator. A module can use these to
 * inspect its input, construct its target, and durably persist typed state;
 * it does not get to mutate the coordinator phase or the promotion journal. */
export interface MigrationModuleContext {
	readonly dataDir: string
	readonly sourceDataDir: string
	readonly targetDataDir: string
	readonly source: LocalSchemaIdentity
	readonly target: LocalSchemaIdentity
	readonly cutoffAt: string
	readonly step: MigrationStepJournal
	readonly openSource: <A>(
		fn: (db: MigrationDb) => Effect.Effect<A, MigrationError>,
		options?: MigrationDbOptions,
	) => Effect.Effect<A, MigrationError>
	readonly openTarget: <A>(
		fn: (db: MigrationDb) => Effect.Effect<A, MigrationError>,
		options?: MigrationDbOptions,
	) => Effect.Effect<A, MigrationError>
	/** Close the coordinator-owned chDB session before a module performs a
	 * filesystem-level clone of a clean, stopped store. */
	readonly closeStores: Effect.Effect<void, MigrationError>
	readonly ensureCapacity: Effect.Effect<void, MigrationError>
	readonly saveStep: (update: MigrationStepUpdate) => Effect.Effect<void, MigrationError>
}

/**
 * A compile-time migration module. The registry is intentionally static: a
 * migration must ship with the CLI so its code, schema identities, and tests
 * are reviewed together. The coordinator owns transaction safety; modules own
 * transition-specific data movement and semantic verification.
 */
export interface LocalStoreMigrationModule<State = unknown, Progress = unknown> {
	readonly id: string
	/** Bump this when executable behavior or persisted state semantics change;
	 * prose/disposition wording is intentionally not part of the resume key. */
	readonly moduleVersion: number
	readonly description: string
	readonly from: Readonly<LocalSchemaIdentity>
	readonly to: Readonly<LocalSchemaIdentity>
	readonly operations: ReadonlyArray<MigrationOperation>
	readonly dispositions: ReadonlyArray<StateDispositionEntry>
	/** Decode values restored from the untrusted JSON journal before handing them
	 * to executable module code. A decoder must reject malformed or unknown
	 * state rather than manufacturing defaults. */
	decodeState(value: unknown): State
	decodeProgress(value: unknown): Progress | undefined
	preflight(context: MigrationModuleContext): Effect.Effect<State, MigrationError>
	prepareTarget(context: MigrationModuleContext, state: State): Effect.Effect<State, MigrationError>
	apply(
		context: MigrationModuleContext,
		state: State,
		progress: Progress | undefined,
	): Effect.Effect<Progress, MigrationError>
	verify(
		context: MigrationModuleContext,
		state: State,
		progress: Progress,
	): Effect.Effect<void, MigrationError>
	/** An undefined field in the result leaves the journal's value as it was. */
	recover(
		context: MigrationModuleContext,
		state: State | undefined,
		progress: Progress | undefined,
	): Effect.Effect<
		{ readonly state?: State | undefined; readonly progress?: Progress | undefined },
		MigrationError
	>
}

/** The registry is heterogeneous at runtime; the coordinator erases the
 * module-specific state types only at this boundary. Each concrete module
 * remains strongly typed internally. */
// oxlint-disable-next-line typescript/no-explicit-any -- erased registry boundary, see above
export type AnyLocalStoreMigrationModule = LocalStoreMigrationModule<any, any>
export type LocalStoreMigration = AnyLocalStoreMigrationModule
