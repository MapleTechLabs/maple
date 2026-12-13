/**
 * Revoked ingest keys (`INGEST_BLOCKED_KEYS`), refused twice: at Cloudflare's edge, so their
 * traffic never reaches an ALB, and by the gateway itself after it normalizes the header.
 */
import * as Num from "effect/Number"
import { adopt } from "alchemy/AdoptPolicy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import {
	MAPLE_REGIONS,
	type MapleRegion,
	type MapleStage,
	resolveMapleDomains,
} from "@maple/infra/cloudflare"
import type { PlainEnv } from "@maple/infra/env"

/** The zone every prd ingest hostname lives in. */
const PRD_ZONE = "maple.dev"

const INGEST_KEY_LIST_SCHEMA = Schema.String.pipe(
	Schema.decodeTo(
		Schema.Array(Schema.String.check(Schema.isPattern(/^maple_(pk|sk|src)_[A-Za-z0-9_-]+$/))),
		SchemaTransformation.transform<ReadonlyArray<string>, string>({
			decode: (raw) =>
				raw
					.split(",")
					.map((key) => key.trim())
					.filter((key) => key !== ""),
			encode: (keys) => keys.join(","),
		}),
	),
)

const keyListConfig = (envKey: string) =>
	Config.schema(INGEST_KEY_LIST_SCHEMA, envKey).pipe(Config.withDefault([]))

/**
 * `INGEST_BLOCKED_KEYS`, comma-separated. Keys are `maple_pk_`/`maple_sk_`/`maple_src_` + base64url,
 * so a value can never break out of the WAF expression.
 */
const blockedIngestKeys = keyListConfig("INGEST_BLOCKED_KEYS")

/**
 * Optional EU-specific revoked keys (`INGEST_BLOCKED_KEYS_EU`) read by the US prd deploy (the sole
 * owner of the `maple.dev` zone's `http_request_firewall_custom` ruleset) so EU revocations can be
 * enforced at Cloudflare's edge without polluting US gateway env vars.
 */
const blockedIngestKeysEu = keyListConfig("INGEST_BLOCKED_KEYS_EU")

const dedupeKeys = (keys: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(keys)]

/**
 * The gateway's own check (`parse_blocked_ingest_keys`). On EU, merges `INGEST_BLOCKED_KEYS` and
 * `INGEST_BLOCKED_KEYS_EU` so either variable reaches the EU gateway as well as the edge WAF.
 */
export const blockedIngestKeysEnv = (region: MapleRegion): Config.Config<PlainEnv> =>
	region === "eu"
		? Config.all([blockedIngestKeys, blockedIngestKeysEu]).pipe(
				Config.map(([shared, eu]): PlainEnv => {
					const merged = dedupeKeys([...shared, ...eu])
					return merged.length > 0 ? { INGEST_BLOCKED_KEYS: merged.join(",") } : {}
				}),
			)
		: Config.map(blockedIngestKeys, (keys): PlainEnv => {
				const unique = dedupeKeys(keys)
				return unique.length > 0 ? { INGEST_BLOCKED_KEYS: unique.join(",") } : {}
			})

/** Cloudflare custom WAF rule expression character ceiling. */
export const MAX_WAF_EXPRESSION_LENGTH = 4096

const keyPredicates = (key: string): readonly [string, string] => [
	`any(http.request.headers["authorization"][*] contains "${key}")`,
	`any(http.request.headers["x-maple-ingest-key"][*] contains "${key}")`,
]

/**
 * Build one or more Cloudflare Ruleset Engine expressions matching revoked keys on `hosts`,
 * chunking keys so every expression stays within `MAX_WAF_EXPRESSION_LENGTH` (4,096 chars).
 *
 * Uses `lower(http.host)` and substring `contains` on both `authorization` and
 * `x-maple-ingest-key` headers (supported on every Cloudflare plan) so case variants of the
 * `Bearer` scheme (`bearer`, `BEARER`), repeated whitespace, and padded header values are all
 * blocked at the edge rather than bypassing WAF and reaching the ALB.
 */
export const buildBlockedKeysExpressions = (
	hosts: ReadonlyArray<string>,
	keys: ReadonlyArray<string>,
	maxLength = MAX_WAF_EXPRESSION_LENGTH,
): ReadonlyArray<string> => {
	const uniqueKeys = dedupeKeys(keys)
	const uniqueHosts = [...new Set(hosts.map((host) => host.toLowerCase()))]
	if (uniqueKeys.length === 0 || uniqueHosts.length === 0) return []
	const prefix = `lower(http.host) in {${uniqueHosts.map((host) => `"${host}"`).join(" ")}} and (`
	const suffix = ")"
	const expressions: string[] = []
	let current: string[] = []
	let currentLen = Num.sum(prefix.length, suffix.length)

	for (const key of uniqueKeys) {
		const [authCheck, headerCheck] = keyPredicates(key)
		const addition = `${authCheck} or ${headerCheck}`
		const sepLen = current.length === 0 ? 0 : 4 // " or "
		if (current.length > 0 && Num.sum(Num.sum(currentLen, sepLen), addition.length) > maxLength) {
			expressions.push(`${prefix}${current.join(" or ")}${suffix}`)
			current = [authCheck, headerCheck]
			currentLen = Num.sum(Num.sum(prefix.length, suffix.length), addition.length)
		} else {
			current.push(authCheck, headerCheck)
			currentLen = Num.sum(currentLen, Num.sum(sepLen, addition.length))
		}
	}
	if (current.length > 0) {
		expressions.push(`${prefix}${current.join(" or ")}${suffix}`)
	}
	return expressions
}

/** Single-expression convenience wrapper when keys fit within one WAF rule. */
export const buildBlockedKeysExpression = (
	hosts: ReadonlyArray<string>,
	keys: ReadonlyArray<string>,
): string | undefined => buildBlockedKeysExpressions(hosts, keys, Number.POSITIVE_INFINITY)[0]

const rulesForChunkedExpressions = (
	description: string,
	expressions: ReadonlyArray<string>,
): Cloudflare.Ruleset.Rule[] =>
	expressions.map((expression, index) => ({
		description:
			expressions.length === 1
				? description
				: `${description} (${Num.increment(index)}/${expressions.length})`,
		action: "block",
		expression,
	}))

/**
 * Build the custom WAF rules for `stage` covering both US and EU ingest hostnames.
 *
 * - When only `shared` (`INGEST_BLOCKED_KEYS`) is set, emits rule(s) covering all prd ingest hosts.
 * - When `eu` (`INGEST_BLOCKED_KEYS_EU`) adds EU-specific keys, emits per-region rules so US keys
 *   apply everywhere and EU-only keys apply on the EU ingest host without split-brain.
 * - Chunks large key lists across multiple rules so no expression exceeds 4,096 characters.
 */
export const buildBlockedKeysRules = (
	stage: MapleStage,
	{
		shared,
		eu = [],
	}: {
		readonly shared: ReadonlyArray<string>
		readonly eu?: ReadonlyArray<string>
	},
): Cloudflare.Ruleset.Rule[] => {
	const sharedKeys = dedupeKeys(shared)
	const euMergedKeys = dedupeKeys([...sharedKeys, ...eu])
	const euHasExtra = euMergedKeys.length > sharedKeys.length

	if (!euHasExtra) {
		const hosts = MAPLE_REGIONS.flatMap((region) => resolveMapleDomains({ stage, region }).ingest ?? [])
		return rulesForChunkedExpressions(
			"Block revoked ingest keys",
			buildBlockedKeysExpressions(hosts, sharedKeys),
		)
	}

	const rules: Cloudflare.Ruleset.Rule[] = []
	const usHosts = resolveMapleDomains({ stage, region: "us" }).ingest
	if (usHosts) {
		rules.push(
			...rulesForChunkedExpressions(
				"Block revoked US ingest keys",
				buildBlockedKeysExpressions([usHosts], sharedKeys),
			),
		)
	}
	const euHosts = resolveMapleDomains({ stage, region: "eu" }).ingest
	if (euHosts) {
		rules.push(
			...rulesForChunkedExpressions(
				"Block revoked EU ingest keys",
				buildBlockedKeysExpressions([euHosts], euMergedKeys),
			),
		)
	}
	return rules
}

/**
 * The edge rule. This owns the `maple.dev` zone's whole custom-WAF phase: a rule added in the
 * dashboard is overwritten, so add it here instead. One owner (US prd) covers both US and EU
 * hostnames; EU prd warns if it carries local `INGEST_BLOCKED_KEYS` so operators remember to sync
 * them to the US deploy env (`INGEST_BLOCKED_KEYS` or `INGEST_BLOCKED_KEYS_EU`) for edge blocking.
 */
export const blockIngestKeysAtEdge = (stage: MapleStage, region: MapleRegion) =>
	Effect.gen(function* () {
		const shared = yield* blockedIngestKeys
		const eu = yield* blockedIngestKeysEu

		if (region !== "us") {
			if (shared.length > 0 || eu.length > 0) {
				yield* Effect.logWarning(
					`EU ingest deploy has ${dedupeKeys([...shared, ...eu]).length} blocked key(s) enforced at origin; ensure they are also set in US prod INGEST_BLOCKED_KEYS or INGEST_BLOCKED_KEYS_EU so Cloudflare WAF blocks them at the edge.`,
				)
			}
			return undefined
		}

		const rules = buildBlockedKeysRules(stage, { shared, eu })
		const zone = yield* Cloudflare.Zone.Zone("maple-dev-zone", { name: PRD_ZONE }).pipe(
			adopt(true),
			RemovalPolicy.retain(),
		)
		return yield* Cloudflare.Ruleset.Ruleset("waf-custom-rules", {
			zone,
			phase: "http_request_firewall_custom",
			// Unchanged since the rule lived in apps/ingest/alchemy.run.ts: a new one only rewrites the ruleset.
			description: "Managed by alchemy (apps/ingest/alchemy.run.ts)",
			rules,
		})
	})
