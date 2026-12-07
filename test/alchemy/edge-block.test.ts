import { Array as Arr, ConfigProvider, Effect, Exit } from "effect"
import { expect, test } from "vitest"
import {
	blockedIngestKeysEnv,
	buildBlockedKeysExpression,
	buildBlockedKeysRules,
} from "../../apps/ingest/alchemy/edge-block.ts"

const PRD = { kind: "prd" } as const
const KEY_US = "maple_pk_abc123_US"
const KEY_EU = "maple_sk_xyz789-EU"

const resolveEnv = (region: "us" | "eu", values: Record<string, string>) =>
	Effect.runSyncExit(blockedIngestKeysEnv(region).parse(ConfigProvider.fromUnknown(values)))

test("buildBlockedKeysExpression normalizes host casing and matches both headers with contains", () => {
	const expr = buildBlockedKeysExpression(["Ingest.Maple.Dev", "ingest.maple.dev"], [KEY_US, KEY_US])
	expect(expr).toBe(
		`lower(http.host) in {"ingest.maple.dev"} and (` +
			`any(http.request.headers["authorization"][*] contains "${KEY_US}") or ` +
			`any(http.request.headers["x-maple-ingest-key"][*] contains "${KEY_US}"))`,
	)
})

test("buildBlockedKeysExpression returns undefined when keys or hosts are empty", () => {
	expect(buildBlockedKeysExpression(["ingest.maple.dev"], [])).toBeUndefined()
	expect(buildBlockedKeysExpression([], [KEY_US])).toBeUndefined()
})

test("buildBlockedKeysRules returns no rules when no keys are blocked", () => {
	expect(buildBlockedKeysRules(PRD, { shared: [], eu: [] })).toEqual([])
})

test("buildBlockedKeysRules emits one rule across both regions when only shared keys are set", () => {
	const rules = buildBlockedKeysRules(PRD, { shared: [KEY_US] })
	expect(rules).toHaveLength(1)
	expect(rules[0]).toEqual({
		description: "Block revoked ingest keys",
		action: "block",
		expression:
			`lower(http.host) in {"ingest.maple.dev" "ingest.eu.maple.dev"} and (` +
			`any(http.request.headers["authorization"][*] contains "${KEY_US}") or ` +
			`any(http.request.headers["x-maple-ingest-key"][*] contains "${KEY_US}"))`,
	})
})

test("buildBlockedKeysRules splits US and EU rules when EU-specific keys are present", () => {
	const rules = buildBlockedKeysRules(PRD, { shared: [KEY_US], eu: [KEY_EU] })
	expect(Arr.map(rules, (rule) => rule.description)).toEqual([
		"Block revoked US ingest keys",
		"Block revoked EU ingest keys",
	])
	expect(rules[0]?.expression).toContain(`lower(http.host) in {"ingest.maple.dev"}`)
	expect(rules[0]?.expression).toContain(KEY_US)
	expect(rules[0]?.expression).not.toContain(KEY_EU)
	expect(rules[1]?.expression).toContain(`lower(http.host) in {"ingest.eu.maple.dev"}`)
	expect(rules[1]?.expression).toContain(KEY_US)
	expect(rules[1]?.expression).toContain(KEY_EU)
})

test("buildBlockedKeysRules emits only the EU rule when only EU keys are blocked", () => {
	const rules = buildBlockedKeysRules(PRD, { shared: [], eu: [KEY_EU] })
	expect(rules).toHaveLength(1)
	expect(rules[0]?.description).toBe("Block revoked EU ingest keys")
	expect(rules[0]?.expression).toContain(`lower(http.host) in {"ingest.eu.maple.dev"}`)
	expect(rules[0]?.expression).toContain(KEY_EU)
})

test("blockedIngestKeysEnv passes shared keys on US and merges EU keys on EU", () => {
	const us = resolveEnv("us", {
		INGEST_BLOCKED_KEYS: ` ${KEY_US} , ${KEY_US} `,
		INGEST_BLOCKED_KEYS_EU: KEY_EU,
	})
	expect(Exit.isSuccess(us) ? us.value : undefined).toEqual({
		INGEST_BLOCKED_KEYS: KEY_US,
	})

	const eu = resolveEnv("eu", {
		INGEST_BLOCKED_KEYS: KEY_US,
		INGEST_BLOCKED_KEYS_EU: `${KEY_EU},${KEY_US}`,
	})
	expect(Exit.isSuccess(eu) ? eu.value : undefined).toEqual({
		INGEST_BLOCKED_KEYS: `${KEY_US},${KEY_EU}`,
	})
})

test("blockedIngestKeysEnv rejects keys that could break out of WAF expression syntax", () => {
	const bad = resolveEnv("us", { INGEST_BLOCKED_KEYS: 'maple_pk_abc" or true' })
	expect(Exit.isFailure(bad)).toBe(true)
})
