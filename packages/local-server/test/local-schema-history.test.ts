import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { Array as Arr, String as Str } from "effect"
import { encodeJson } from "../src/json"
import {
	LOCAL_SCHEMA_HISTORY_TIP,
	localSchemaHistory,
	localSchemaIdentity,
	localSchemaSnapshot,
} from "../src/local-schema-history"
import { CURRENT_LOCAL_SCHEMA, LEGACY_LOCAL_SCHEMA, LOCAL_SCHEMA_SQL } from "../src/schema-identity"
import { schemaDigest } from "../src/store-version"

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

describe("local schema history", () => {
	it("derives v0..v53 exactly as the literal entries that journals and markers already carry", () => {
		// The hash of the 54 hand-written entries this derivation replaced, including key order.
		expect(
			sha256(encodeJson(Arr.map(localSchemaHistory().slice(0, 54), (entry) => ({ ...entry })))),
		).toBe("83a483174119f6134ea4ec556395d027f3033be5795c7487942d35712eba5684")
	})

	it("ends at the current schema and starts at the legacy store", () => {
		expect(localSchemaHistory()).toHaveLength(LOCAL_SCHEMA_HISTORY_TIP + 1)
		expect(localSchemaIdentity(LOCAL_SCHEMA_HISTORY_TIP)).toEqual(CURRENT_LOCAL_SCHEMA)
		expect(schemaDigest(localSchemaSnapshot(LOCAL_SCHEMA_HISTORY_TIP).sql)).toBe(
			schemaDigest(LOCAL_SCHEMA_SQL),
		)
		expect(localSchemaIdentity(0)).toMatchObject({ ...LEGACY_LOCAL_SCHEMA, manifestDigest: "" })
	})

	it("refuses versions it has no snapshot for", () => {
		expect(() => localSchemaSnapshot(0)).toThrow(/no bundled DDL snapshot/)
		expect(() => localSchemaIdentity(LOCAL_SCHEMA_HISTORY_TIP + 1)).toThrow(/no entry for version/)
	})

	it("round-trips delta blocks byte-for-byte", async () => {
		const { formatSchemaDeltaBlock, reconstructSchemaVersions } = await import(
			"../src/schema-history-delta"
		)
		const v1 = "CREATE TABLE a (id Int32);\n-- end\n"
		const v2 = "CREATE TABLE a (id Int32, name String);\nCREATE TABLE b (x UInt8);\n-- end\n"
		const v3 = "CREATE TABLE a (id Int32, name String);\n-- end\n"
		const deltas = formatSchemaDeltaBlock(2, v1, v2) + formatSchemaDeltaBlock(3, v2, v3)
		expect(reconstructSchemaVersions(v1, deltas)).toEqual([v1, v2, v3])
		// CRLF checkouts reconstruct identical LF SQL.
		const crlfV1 = Str.replaceAll("\n", "\r\n")(v1)
		const crlfDeltas = Str.replaceAll("\n", "\r\n")(deltas)
		expect(reconstructSchemaVersions(crlfV1, crlfDeltas)).toEqual([v1, v2, v3])
	})
})
