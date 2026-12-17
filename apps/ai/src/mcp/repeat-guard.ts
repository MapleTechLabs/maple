import { EdgeCacheWriteDeferral, type EdgeCacheServiceApi } from "@maple/cache"
import type { McpToolSurface } from "@maple/domain/mcp-manifest"
import type { TenantContext } from "@maple/domain/http"
import {
	Array as Arr,
	DateTime,
	Duration,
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
const ANSWER_TTL = Duration.seconds(60)
/** How long an identical call that hit a query limit is refused without running. */
const LIMIT_TTL = Duration.minutes(5)

/** One entry per call holds its last outcome, so a guarded call costs a single cache read. */
const BUCKET = "mcp-repeat"

/** Limits that depend on load rather than on the query, so a repeat may well pass. */
const TRANSIENT_SETTINGS: ReadonlySet<string> = new Set(["max_threads", "data_source_rate_limit"])

/** Whether a repeat of a call that hit `setting` may pass, so it is neither refused nor told it would fail. */
export const isTransientBudgetSetting = (setting: string): boolean => TRANSIENT_SETTINGS.has(setting)

/** The last outcome of one call, as the edge cache keeps it. */
const Outcome = Schema.Union([
	Schema.TaggedStruct("Answered", {
		at: Schema.DateTimeUtcFromMillis,
		content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
		structuredContent: Schema.optional(Schema.Json),
	}),
	Schema.TaggedStruct("LimitHit", {
		at: Schema.DateTimeUtcFromMillis,
		setting: Schema.String,
		message: Schema.String,
	}),
]).pipe(Schema.toTaggedUnion("_tag"))
type Outcome = typeof Outcome.Type

const decodeOutcome = Schema.decodeUnknownOption(Outcome)
const encodeOutcome = Schema.encodeEffect(Outcome)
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
 * with the same access: org, user, key, permissions, namespaces and scopes. Kept as the whole
 * text (the cache hashes it with SHA-256), never a short hash two callers could share.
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

/** "12s ago", whole seconds. */
const ago = (at: DateTime.Utc, now: DateTime.Utc): string =>
	Duration.format(Duration.seconds(Num.round(Duration.toSeconds(DateTime.distance(at, now)), 0)))

/** A cache read that never fails the call: an unreadable or undecodable entry is a miss. */
const readOutcome = (cache: EdgeCacheServiceApi, key: string) =>
	cache
		.rawGet<unknown>(BUCKET, key)
		.pipe(Effect.orElseSucceed(Option.none<unknown>), Effect.map(Option.flatMap(decodeOutcome)))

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
		return Option.match(repeatKey(tenant, call.name, call.input, surface), {
			onNone: () => run,
			onSome: (key) =>
				Effect.gen(function* () {
					const now = yield* DateTime.now
					const refuse = (hit: Extract<Outcome, { _tag: "LimitHit" }>) =>
						Effect.annotateCurrentSpan("maple.mcp.repeat", "refused").pipe(
							Effect.andThen(
								new McpQueryBudgetError({
									message: `This exact call hit its query limit ${ago(hit.at, now)} ago and would again, so it was not run. Change the call before retrying (a narrower window, more filters, a rollup table). The earlier failure: ${hit.message}`,
									pipeName: call.name,
									setting: hit.setting,
								}),
							),
						)
					const reuse = (answered: Extract<Outcome, { _tag: "Answered" }>) =>
						Effect.annotateCurrentSpan("maple.mcp.repeat", "reused").pipe(
							Effect.as<McpToolResult>({
								...Option.match(Option.fromUndefinedOr(answered.structuredContent), {
									onNone: () => undefined,
									onSome: (structuredContent) => ({ structuredContent }),
								}),
								content: [
									...answered.content,
									{
										type: "text",
										text: `(Same answer as the identical call ${ago(answered.at, now)} ago: identical calls reuse it for ${Duration.format(ANSWER_TTL)}. Change the arguments for a fresh read.)`,
									},
								],
							}),
						)
					const defer = yield* EdgeCacheWriteDeferral
					// A cache write never fails or delays the call it follows.
					const remember = (outcome: Outcome, ttl: Duration.Duration) =>
						defer(
							encodeOutcome(outcome).pipe(
								Effect.flatMap((stored) =>
									cache.rawPut(BUCKET, key, stored, Duration.toSeconds(ttl)),
								),
								Effect.ignore,
							),
						)
					const runAndRemember = run.pipe(
						Effect.tap((result) =>
							result.isError === true
								? Effect.void
								: remember(
										Outcome.cases.Answered.make({
											at: now,
											content: result.content,
											...Option.match(
												Option.fromUndefinedOr(result.structuredContent),
												{
													onNone: () => undefined,
													onSome: (structuredContent) => ({ structuredContent }),
												},
											),
										}),
										ANSWER_TTL,
									),
						),
						Effect.tapError((error) =>
							isBudgetError(error) && !isTransientBudgetSetting(error.setting)
								? remember(
										Outcome.cases.LimitHit.make({
											at: now,
											setting: error.setting,
											message: error.message,
										}),
										LIMIT_TTL,
									)
								: Effect.void,
						),
					)
					const stored = yield* readOutcome(cache, key)
					return yield* Option.match(stored, {
						onNone: () => runAndRemember,
						onSome: Outcome.match({ LimitHit: refuse, Answered: reuse }),
					})
				}),
		})
	}
