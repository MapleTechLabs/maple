import { EdgeCacheWriteDeferral, type EdgeCacheServiceApi } from "@maple/cache"
import type { McpToolSurface } from "@maple/domain/mcp-manifest"
import type { TenantContext } from "@maple/domain/http"
import {
	Array as Arr,
	Clock,
	Effect,
	Number as Num,
	Option,
	Order,
	Predicate,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { canonicalToolCall } from "./tools/tool-name-aliases"
import { McpQueryBudgetError, type McpToolResult } from "./tools/types"

/**
 * Agents re-send the same warehouse read verbatim: 61 copies of one run_sql in 7.5 minutes, and a
 * query_data retried every 30s into its 30s timeout (prd 2026-12-16/17). Each copy cost the full
 * query. Read-only tools only, so a reused answer never skips a write.
 */
const GUARDED_TOOLS: ReadonlySet<string> = new Set(["run_sql", "query_data", "search_traces"])

/** How long an identical call reuses a successful answer. Short: relative windows move with `now`. */
export const RESULT_TTL_SECONDS = 60
/** How long an identical call that hit a query limit is refused without running. */
const BUDGET_TTL_SECONDS = 300

const RESULT_BUCKET = "mcp-repeat-result"
const BUDGET_BUCKET = "mcp-repeat-budget"

/** Limits that depend on load rather than on the query, so a repeat may well pass. */
const TRANSIENT_SETTINGS: ReadonlySet<string> = new Set(["max_threads", "data_source_rate_limit"])

/** Whether a repeat of a call that hit `setting` may pass, so it is neither refused nor told it would fail. */
export const isTransientBudgetSetting = (setting: string): boolean => TRANSIENT_SETTINGS.has(setting)

const StoredResult = Schema.Struct({
	at: Schema.Number,
	content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
	structuredContent: Schema.optional(Schema.Json),
})

const StoredBudget = Schema.Struct({
	at: Schema.Number,
	setting: Schema.String,
	message: Schema.String,
})

const decodeResult = Schema.decodeUnknownOption(StoredResult)
const decodeBudget = Schema.decodeUnknownOption(StoredBudget)
const isBudgetError = Schema.is(McpQueryBudgetError)

// BOUNDARY: tool input is unparsed JSON from the caller; only its shape is read, to order keys.
/** The input with object keys sorted, so `{a,b}` and `{b,a}` name the same call. */
const sortKeys = (value: unknown): unknown => {
	if (Arr.isArray(value)) return Arr.map(value, sortKeys)
	if (!Predicate.isObject(value)) return value
	const entries = Arr.sort(Rec.toEntries(value), byKey)
	return Rec.fromEntries(Arr.map(entries, ([key, entry]) => [key, sortKeys(entry)] as const))
}

const byKey: Order.Order<readonly [string, unknown]> = Order.mapInput(Str.Order, ([key]) => key)

const encodeJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/**
 * Everything that decides what a call may see, so an answer is reused only by the same caller
 * with the same access: org, user, key, permissions, namespaces and scopes.
 */
export const repeatKey = (
	tenant: TenantContext,
	tool: string,
	input: unknown,
	surface: McpToolSurface,
): Option.Option<string> =>
	encodeJson(
		sortKeys({
			org: tenant.orgId,
			user: tenant.userId,
			key: tenant.apiKeyId ?? null,
			permissions: Arr.sort(tenant.permissions, Str.Order),
			namespaces: tenant.namespaces === undefined ? null : Arr.sort(tenant.namespaces, Str.Order),
			scopes: tenant.scopes === undefined ? null : Arr.sort(tenant.scopes, Str.Order),
			surface,
			tool,
			input,
		}),
	)

const ageSeconds = (now: number, at: number): number =>
	Num.max(0, Num.round(Num.divideUnsafe(Num.subtract(now, at), 1000), 0))

/** A cache read that never fails the call: an unreadable entry is a miss. */
const read = (cache: EdgeCacheServiceApi, bucket: string, key: string) =>
	cache.rawGet<unknown>(bucket, key).pipe(Effect.orElseSucceed(() => Option.none<unknown>()))

/**
 * Wrap one tool call: refuse an identical call that just hit a query limit, reuse an identical
 * call's answer from the last minute, and remember this call's outcome for the next one.
 * Calls to other tools run untouched.
 */
export const guardRepeats =
	(
		cache: EdgeCacheServiceApi,
		tenant: TenantContext,
		name: string,
		input: unknown,
		surface: McpToolSurface,
	) =>
	<E, R>(
		run: Effect.Effect<McpToolResult, E, R>,
	): Effect.Effect<McpToolResult, E | McpQueryBudgetError, R> => {
		const call = canonicalToolCall(name, input)
		if (!GUARDED_TOOLS.has(call.name)) return run
		const encoded = repeatKey(tenant, call.name, call.input, surface)
		if (Option.isNone(encoded)) return run
		const key = encoded.value
		return Effect.gen(function* () {
			const [budget, cached] = yield* Effect.all(
				[read(cache, BUDGET_BUCKET, key), read(cache, RESULT_BUCKET, key)],
				{ concurrency: 2 },
			)
			const now = yield* Clock.currentTimeMillis
			const refused = Option.flatMap(budget, decodeBudget)
			if (Option.isSome(refused)) {
				yield* Effect.annotateCurrentSpan("maple.mcp.repeat", "refused")
				return yield* new McpQueryBudgetError({
					message: `This exact call hit its query limit ${ageSeconds(now, refused.value.at)}s ago and would again, so it was not run. Change the call before retrying (a narrower window, more filters, a rollup table). The earlier failure: ${refused.value.message}`,
					pipeName: call.name,
					setting: refused.value.setting,
				})
			}
			const reused = Option.flatMap(cached, decodeResult)
			if (Option.isSome(reused)) {
				yield* Effect.annotateCurrentSpan("maple.mcp.repeat", "reused")
				return {
					...Option.match(Option.fromUndefinedOr(reused.value.structuredContent), {
						onNone: () => undefined,
						onSome: (structuredContent) => ({ structuredContent }),
					}),
					content: [
						...reused.value.content,
						{
							type: "text",
							text: `(Same answer as the identical call ${ageSeconds(now, reused.value.at)}s ago: identical calls reuse it for ${RESULT_TTL_SECONDS}s. Change the arguments for a fresh read.)`,
						},
					],
				}
			}
			const defer = yield* EdgeCacheWriteDeferral
			const remember = (bucket: string, value: unknown, ttlSeconds: number) =>
				defer(cache.rawPut(bucket, key, value, ttlSeconds).pipe(Effect.ignore))
			return yield* run.pipe(
				Effect.tap((result) =>
					result.isError === true
						? Effect.void
						: remember(
								RESULT_BUCKET,
								{
									at: now,
									content: result.content,
									structuredContent: result.structuredContent,
								},
								RESULT_TTL_SECONDS,
							),
				),
				Effect.tapError((error) =>
					isBudgetError(error) && !isTransientBudgetSetting(error.setting)
						? remember(
								BUDGET_BUCKET,
								{ at: now, setting: error.setting, message: error.message },
								BUDGET_TTL_SECONDS,
							)
						: Effect.void,
				),
			)
		})
	}
