import schemaV1Sql from "./schema/history/local-schema-v1.sql" with { type: "text" }
import schemaDeltasSql from "./schema/history/local-schema-deltas.sql" with { type: "text" }
import { Array as Arr, Number as Num } from "effect"
import { reconstructSchemaVersions } from "./schema-history-delta"
import { buildLocalSchemaManifest, type LocalSchemaManifest } from "./schema-manifest"
import { LEGACY_LOCAL_SCHEMA, LEGACY_LOCAL_SCHEMA_VERSION, type LocalSchemaIdentity } from "./schema-identity"
import { schemaDigest, schemaFingerprint } from "./store-version"
import { CHDB_VERSION } from "./version"

/**
 * Append-only local-store schema history, reconstructed from the frozen v1 DDL
 * plus per-version line deltas in `schema/history/local-schema-deltas.sql`.
 *
 * Every version is immutable once shipped (the schema gate compares each
 * reconstructed snapshot to the base branch byte for byte), so each version's
 * identity is a pure function of its reconstructed DDL. `local-schema:bump`
 * appends the next delta block to `local-schema-deltas.sql`.
 */
const SNAPSHOT_SQL: ReadonlyArray<string> = reconstructSchemaVersions(schemaV1Sql, schemaDeltasSql)

export interface LocalSchemaSnapshot {
	readonly version: number
	readonly sql: string
	readonly manifest: LocalSchemaManifest
	readonly manifestDigest: string
}

export interface LocalSchemaHistoryEntry {
	readonly version: number
	readonly fingerprint: string
	readonly digest: string
	readonly manifestDigest: string
	readonly projectRevision: string
}

/** The newest schema version with a frozen snapshot; v0 has none. */
export const LOCAL_SCHEMA_HISTORY_TIP = SNAPSHOT_SQL.length

const snapshots = new Map<number, LocalSchemaSnapshot>()

/** The frozen DDL and manifest a migration step builds and verifies for `version`, built on first use. */
export const localSchemaSnapshot = (version: number): LocalSchemaSnapshot => {
	const cached = snapshots.get(version)
	if (cached !== undefined) return cached
	const sql = Number.isInteger(version) && version >= 1 ? SNAPSHOT_SQL[Num.decrement(version)] : undefined
	if (sql === undefined) throw new Error(`no bundled DDL snapshot for local schema version ${version}`)
	const manifest = buildLocalSchemaManifest(sql)
	const snapshot = Object.freeze({ version, sql, manifest, manifestDigest: manifest.digest })
	snapshots.set(version, snapshot)
	return snapshot
}

// Generated headers recorded the project revision up to v11; every later entry
// carries v11's forward, so identities already written to journals stay identical.
const LAST_RECORDED_PROJECT_REVISION = 11

const headerProjectRevision = (version: number): string => {
	const match = /^-- projectRevision: ([0-9a-f]{64})$/m.exec(localSchemaSnapshot(version).sql)
	if (match?.[1] === undefined)
		throw new Error(`local schema v${version} snapshot has no projectRevision header`)
	return match[1]
}

const LEGACY_ENTRY: LocalSchemaHistoryEntry = Object.freeze({
	version: LEGACY_LOCAL_SCHEMA_VERSION,
	fingerprint: LEGACY_LOCAL_SCHEMA.fingerprint,
	digest: LEGACY_LOCAL_SCHEMA.digest,
	manifestDigest: "",
	projectRevision: LEGACY_LOCAL_SCHEMA.projectRevision ?? "",
})

const entries = new Map<number, LocalSchemaHistoryEntry>()

const historyEntry = (version: number): LocalSchemaHistoryEntry => {
	if (version === LEGACY_LOCAL_SCHEMA_VERSION) return LEGACY_ENTRY
	const cached = entries.get(version)
	if (cached !== undefined) return cached
	const snapshot = localSchemaSnapshot(version)
	const entry = Object.freeze({
		version,
		fingerprint: schemaFingerprint(snapshot.sql),
		digest: schemaDigest(snapshot.sql),
		manifestDigest: snapshot.manifestDigest,
		projectRevision: headerProjectRevision(
			Num.ReducerMin.combine(version, LAST_RECORDED_PROJECT_REVISION),
		),
	})
	entries.set(version, entry)
	return entry
}

/** Every structural identity from v0 to the tip, indexed by version. */
export const localSchemaHistory = (): ReadonlyArray<LocalSchemaHistoryEntry> =>
	Arr.makeBy(Num.increment(LOCAL_SCHEMA_HISTORY_TIP), historyEntry)

const identities = new Map<number, LocalSchemaIdentity>()

/**
 * The frozen identity of `version`. Historical migration edges must never point
 * at CURRENT_LOCAL_SCHEMA: when v10 ships, v0 -> v1 must still construct and
 * verify v1 rather than silently changing its destination.
 */
export const localSchemaIdentity = (version: number): LocalSchemaIdentity => {
	const cached = identities.get(version)
	if (cached !== undefined) return cached
	if (!Number.isInteger(version) || version < 0 || version > LOCAL_SCHEMA_HISTORY_TIP)
		throw new Error(`local schema history has no entry for version ${version}`)
	const entry = historyEntry(version)
	// Key order is what journals serialize; keep it.
	const identity = Object.freeze({
		version: entry.version,
		fingerprint: entry.fingerprint,
		digest: entry.digest,
		manifestDigest: entry.manifestDigest,
		chdb: CHDB_VERSION,
		projectRevision: entry.projectRevision,
	})
	identities.set(version, identity)
	return identity
}

/** Immutable SQLite control DDL identities, checked by clickhouse:schema:check. */
export const LOCAL_CONTROL_SCHEMA_HISTORY = Object.freeze([
	Object.freeze({ version: 1, digest: "9af9047b0e0e4f3562c0ee02bab4c25969960712dab862aee73eb5e8dc16b522" }),
] as const)
