// BOUNDARY-FILE: Classifies GraphQL errors and decodes responses before advancing watermarks.
import { type OrgId, IntegrationsUpstreamError } from "@maple/domain/http"
import { Array as Arr, Effect, Option, String as Str, Number as Num } from "effect"
import { HttpClient } from "effect/http"
import { graphqlQuery, type CloudflareGraphqlError } from "@maple/backend-integrations/CloudflareApi"
import { type makeIngestSender, isRefusal } from "@maple/backend-core/ingest/ingest-sender"
import type { CloudflareMetricRows } from "./mapping"
import { metricRowsToOtlp } from "./otlp"
import {
	accountAnalyticsDocument,
	decodeAccountAnalyticsEnvelope,
	decodeZoneAnalyticsEnvelope,
	decodeZoneTagOption,
	toGraphqlTime,
	zoneAnalyticsDocument,
} from "./queries"
import { type CloudflareAnalyticsStateRow, decodeError } from "./datasets"
import type { WorkPart, WorkItem } from "./poll-plan"
import type { AnalyticsState } from "./analytics-state"

/** Classify GraphQL-level errors (HTTP 200 + errors[]) into the poller's reaction. */
type GraphqlErrorKind = "authz" | "disabled" | "quantiles-unavailable" | "rate-limited" | "other"

const graphqlErrorCode = (error: CloudflareGraphqlError): string | null => {
	const extensions = error.extensions
	if (typeof extensions === "object" && extensions !== null && "code" in extensions) {
		const code = extensions.code
		if (typeof code === "string") return code
	}
	return null
}

// Cloudflare gates analytics datasets/fields by plan tier. A query for a dataset (or field) the
// zone's plan doesn't include comes back as an "access controls" / "does not have access to the
// path|field" GraphQL error (sometimes also tagged extensions.code:"authz"). These are expected
// per-plan degradations, not incidents — they must route to the quiet `disabled` /
// `quantiles-unavailable` paths rather than raising `AnalyticsPollError`.
const isPlanGatedMessage = (message: string): boolean => {
	const lower = Str.toLowerCase(message)
	return (
		Str.includes("does not have access to the path")(lower) ||
		Str.includes("does not have access to the field")(lower) ||
		Str.includes("access controls")(lower)
	)
}

/**
 * Cloudflare enforces ~300 GraphQL queries / 5 min per account and reports exhaustion as an
 * HTTP 200 + `errors[]` payload ("Rate limiter budget depleted. Please try again after 5
 * minutes."), so the SDK-level Retry/Retry-After handling never sees it. It is a property of the
 * ACCOUNT and of our own tick pacing — not of a dataset, a zone, or a tenant — so it must never
 * become a per-dataset failure event.
 */
const isRateLimitedMessage = (message: string): boolean => {
	const lower = Str.toLowerCase(message)
	return (
		Str.includes("rate limiter budget depleted")(lower) ||
		Str.includes("rate limit")(lower) ||
		Str.includes("limit exceeded")(lower) ||
		Str.includes("too many requests")(lower)
	)
}

const isRateLimitedCode = (code: string | null): boolean =>
	code != null && /rate[_-]?limit|too[_-]?many[_-]?requests/i.test(code)

const classifyGraphqlErrors = (
	errors: ReadonlyArray<CloudflareGraphqlError>,
	quantileNeedles: ReadonlyArray<string>,
): GraphqlErrorKind => {
	// Checked first: a depleted budget voids the whole document, so any other classification of the
	// same payload would be an artifact of which selection Cloudflare happened to name.
	if (
		Arr.some(
			errors,
			(error) => isRateLimitedMessage(error.message) || isRateLimitedCode(graphqlErrorCode(error)),
		)
	) {
		return "rate-limited"
	}
	const messages = Arr.map(errors, (error) => Str.toLowerCase(error.message))
	// Plan lacks the dataset's timing-quantile fields → the query referenced an "unknown"/"cannot
	// query" field, or Cloudflare reports the plan "does not have access to the field". Degrade to
	// counters-only instead of erroring forever.
	if (
		Arr.some(
			messages,
			(message) =>
				(Str.includes("unknown")(message) ||
					Str.includes("cannot query")(message) ||
					Str.includes("does not have access to the field")(message)) &&
				Arr.some(quantileNeedles, (needle) => Str.includes(needle)(message)),
		)
	) {
		return "quantiles-unavailable"
	}
	// Plan lacks the whole dataset/path → an "access controls" / "does not have access to the path"
	// error. Expected per-plan gating: quietly disable the dataset (stops polling until a settings
	// change / reconnect re-enables it) rather than raising. Checked BEFORE the authz-code branch
	// because Cloudflare tags some plan-gating errors with extensions.code:"authz".
	if (Arr.some(messages, isPlanGatedMessage)) {
		return "disabled"
	}
	// extensions.code carries Cloudflare's machine-readable classification ("authz" on permission
	// failures); the message substrings are only a fallback for errors that omit it.
	if (Arr.some(errors, (error) => graphqlErrorCode(error) === "authz")) return "authz"
	if (
		Arr.some(
			messages,
			(message) =>
				Str.includes("not authorized")(message) ||
				Str.includes("unauthorized")(message) ||
				Str.includes("access denied")(message),
		)
	) {
		return "authz"
	}
	if (
		Arr.some(
			messages,
			(message) => Str.includes("not enabled")(message) || Str.includes("disabled")(message),
		)
	) {
		return "disabled"
	}
	return "other"
}

const graphqlErrorMessage = (errors: ReadonlyArray<CloudflareGraphqlError>): string =>
	Str.slice(
		0,
		500,
	)(
		Arr.join(
			Arr.map(errors, (e) => e.message),
			"; ",
		),
	)

/**
 * Attribute a GraphQL error to the document part that owns it. Execution errors carry a `path`
 * whose string segments include the failing selection's alias; validation errors (e.g. a plan
 * lacking a quantile field rejects the whole document) carry no path, so fall back to matching
 * the dataset's quantile needles against the message. Null → unattributable, applies to every part.
 */
const partForError = (error: CloudflareGraphqlError, parts: ReadonlyArray<WorkPart>): WorkPart | null => {
	if (Arr.isArray(error.path)) {
		for (const segment of error.path) {
			if (typeof segment !== "string") continue
			const part = Arr.findFirst(parts, (candidate) => candidate.dataset.aliases.includes(segment))
			if (Option.isSome(part)) return part.value
		}
	}
	const message = Str.toLowerCase(error.message)
	return Option.getOrNull(
		Arr.findFirst(parts, (candidate) =>
			Arr.some(candidate.dataset.quantileNeedles, (needle) => Str.includes(needle)(message)),
		),
	)
}

/**
 * A genuine poll failure — as opposed to an expected per-plan degradation. Carries everything the
 * single observation seam needs to (a) record health onto `cloudflare_analytics_state` and (b) emit
 * an observable signal. A failure therefore CANNOT be constructed without the context needed to see
 * it, which is the whole point: the old context-free `{ kind: "failed" }` sentinel let every failure
 * path silently drop its own message into a DB column with zero telemetry.
 */
export interface DatasetPollFailure {
	readonly scope: "zone" | "account"
	readonly datasetId: string
	readonly kind: "authz" | "upstream" | "revoked" | "billing" | "other"
	readonly message: string

	/** State rows this failure applies to (used for the health write when not org-wide). */
	readonly rowIds: ReadonlyArray<string>

	/** revoked → record on ALL of the org's rows instead of just `rowIds`. */
	readonly orgWide?: boolean

	/** Also flip `enabled = false` (revoked / hard-disabled datasets). */
	readonly disable?: boolean
}

type PollOutcome =
	| { readonly kind: "advanced"; readonly ingested: number }
	| { readonly kind: "quantiles-downgraded" }
	| { readonly kind: "disabled" }
	| { readonly kind: "rate-limited"; readonly message: string }
	| { readonly kind: "plan-blocked"; readonly message: string }
	| { readonly kind: "failed"; readonly failure: DatasetPollFailure }

	/** A sibling's error nulled the document's data; this part did not fail and is re-queried alone. */
	| { readonly kind: "voided" }

/** Typed constructor so each failure site returns `PollOutcome` (widens the failure off `as const`). */
const failedOutcome = (failure: DatasetPollFailure): PollOutcome => ({ kind: "failed", failure })

/** One dataset's outcome from a batched document poll. */
interface PartResult {
	readonly part: WorkPart
	readonly outcome: PollOutcome
}

/** Every part of a document fails the same way (transport-level errors: revoked/upstream). */
export const allPartsFailed = (
	item: WorkItem,
	kind: DatasetPollFailure["kind"],
	message: string,
	options?: { readonly orgWide?: boolean; readonly disable?: boolean },
): Array<PartResult> =>
	Arr.map(item.parts, (part) => ({
		part,
		outcome: failedOutcome({
			scope: part.dataset.scope,
			datasetId: part.dataset.id,
			kind,
			message,
			rowIds: Arr.map(part.rows, (row) => row.id),
			...options,
		}),
	}))

/**
 * One quiet outcome for the whole document, rather than one per part. A
 * depleted GraphQL budget voids every selection at once, so fanning it out per dataset × zone-chunk
 * turned one self-inflicted pacing problem into ~1,700 `CloudflareAnalyticsPollError` events a day.
 * It is expected degradation (like `quantiles-unavailable`), not an incident: the caller logs a
 * warning, marks the org's tick, and backs off.
 */
const documentRateLimited = (item: WorkItem, message: string): Array<PartResult> => {
	const part = item.parts[0]
	if (part === undefined) return []
	return [{ part, outcome: { kind: "rate-limited", message } }]
}

/** What one chunk polled, so a stalled dataset or zone is one span query away. */
const chunkSpanAttributes = (item: WorkItem, accountId: string, now: number) => {
	const rows = Arr.flatMap(item.parts, (part) => part.rows)
	const zoneNames = Arr.dedupe(
		Arr.flatMap(rows, (row) => (row.zoneName === null ? [] : [row.zoneName])),
	).sort()
	return {
		"maple.cloudflare.account_id": accountId,
		"maple.cloudflare.scope": item.scope,
		"maple.cloudflare.phase": item.phase,
		"maple.cloudflare.datasets": Arr.join(
			Arr.map(item.parts, (part) => part.dataset.id),
			",",
		),
		"maple.cloudflare.zone_count":
			item.scope === "zone" ? Arr.dedupe(Arr.map(rows, (row) => row.zoneId)).length : 0,
		"maple.cloudflare.zones": Arr.join(zoneNames, ","),
		"maple.cloudflare.window.start": toGraphqlTime(item.window.start),
		"maple.cloudflare.window.end": toGraphqlTime(item.window.end),
		"maple.cloudflare.window.lag_ms": Num.subtract(now, item.window.end),
	}
}

/** A chunk's result for its span: the distinct outcome kinds and the rows it shipped. */
const chunkOutcomeAttributes = (results: ReadonlyArray<PartResult>) => ({
	"maple.cloudflare.outcome": Arr.join(Arr.dedupe(Arr.map(results, ({ outcome }) => outcome.kind)), ","),
	"maple.cloudflare.rows_ingested": Arr.reduce(results, 0, (sum, { outcome }) =>
		outcome.kind === "advanced" ? Num.sum(sum, outcome.ingested) : sum,
	),
})

/**
 * Ingest refusing the org's metrics (402: no plan or limit reached; 401/403: key refused). A
 * state the tenant or Maple fixes, not a poll failure: one quiet outcome, recorded on the connection's
 * health, never an exception event. Each tick used to raise one, which is ~1.5k errors a day.
 */
const documentPlanBlocked = (item: WorkItem, message: string): Array<PartResult> => {
	const part = item.parts[0]
	if (part === undefined) return []
	return [{ part, outcome: { kind: "plan-blocked", message } }]
}

/** An ingest refusal (401/402/403): returned, not failed, so the emit span is not an error. */
interface IngestRefused {
	readonly refused: string
}

export interface DatasetContext {
	readonly orgId: OrgId
	readonly accountId: string
	readonly accessToken: string
	readonly ingestKey: string
	readonly sourceId: string | undefined
	readonly liveScripts: ReadonlySet<string> | null
}
export const makeDatasetChunk = (
	apiBaseUrl: string,
	ingest: Effect.Success<typeof makeIngestSender>,
	{ updateRows, recordError, advanceHead, advanceBackfill }: AnalyticsState,
	httpClient: HttpClient.HttpClient,
) => {
	/**
	 * Ship a chunk's metric rows to the ingest gateway as one OTLP/JSON request. Non-2xx and
	 * transport failures surface as {@link IntegrationsUpstreamError} so the poll loop records
	 * them and retries next tick (the watermark only advances on success). Returns the row count,
	 * or {@link IngestRefused} when the gateway refuses the org (billing or a refused key).
	 */
	const emitMetrics = Effect.fnUntraced(function* (
		ingestKey: string,
		rows: CloudflareMetricRows,
		sourceId: string | undefined,
	) {
		const total = Num.sum(rows.sumRows.length, rows.gaugeRows.length)
		if (total === 0) return 0
		const payload = metricRowsToOtlp(rows.sumRows, rows.gaugeRows, { sourceId })
		return yield* ingest
			.send({ signal: "metrics", ingestKey, payload, label: "Cloudflare metrics" })
			.pipe(
				Effect.as(total),
				Effect.catchTag("@maple/backend/ingest/IngestSendError", (error) =>
					// 402 is billing; 401/403 is the org's key refused (an edge block on a revoked key).
					isRefusal(error)
						? Effect.annotateCurrentSpan("maple.cloudflare.ingest_refused", true).pipe(
								Effect.as({ refused: error.message } satisfies IngestRefused),
							)
						: Effect.fail(
								new IntegrationsUpstreamError({ message: error.message, cause: error }),
							),
				),
			)
	})

	/**
	 * One poll step: query a batched document's window, attribute GraphQL-level errors to their
	 * owning selections (quantile downgrade / dataset disabled / failure per part), decode and
	 * map the clean parts, ingest them as one gateway batch, advance each clean part's frontier.
	 * With a single part this is exactly the old single-dataset behavior.
	 */
	const runDatasetChunk = Effect.fnUntraced(function* (
		item: WorkItem,
		context: DatasetContext,
		now: number,
	) {
		const selections = Arr.map(item.parts, (part) =>
			part.dataset.selection({ withQuantiles: item.withQuantiles }),
		)
		const zoneTags =
			item.scope === "zone"
				? [
						...new Set(
							Arr.flatMap(item.parts, (part) => Arr.map(part.rows, (row) => row.zoneId)),
						),
					].sort()
				: null
		const result = yield* graphqlQuery(
			context.accessToken,
			{
				query:
					item.scope === "zone"
						? zoneAnalyticsDocument(selections)
						: accountAnalyticsDocument(selections),
				variables: {
					...(zoneTags == null ? { accountTag: context.accountId } : { zoneTags }),
					start: toGraphqlTime(item.window.start),
					end: toGraphqlTime(item.window.end),
				},
			},
			apiBaseUrl,
		).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))

		// Rate limiting is decided over the WHOLE error set before attribution: the budget belongs
		// to the Cloudflare account, so per-part attribution would multiply one cause into one
		// failure per dataset × zone-chunk. Collapse to a single quiet outcome instead.
		if (result.errors.length > 0 && classifyGraphqlErrors(result.errors, []) === "rate-limited") {
			return documentRateLimited(item, graphqlErrorMessage(result.errors))
		}

		const errorsByPart = new Map<WorkPart, CloudflareGraphqlError[]>()
		const unattributed: CloudflareGraphqlError[] = []
		for (const error of result.errors) {
			const part = partForError(error, item.parts)
			if (part == null) {
				unattributed.push(error)
				continue
			}
			const list = errorsByPart.get(part)
			if (list) list.push(error)
			else errorsByPart.set(part, [error])
		}

		// Unattributable errors apply to EVERY part; each part classifies its error set with its
		// own quantile needles, so a per-plan degradation only downgrades/disables the dataset
		// that owns the failing selection. `rateLimited` stops the pass at that part.
		const classified = yield* Effect.reduce(
			item.parts,
			(): {
				readonly results: ReadonlyArray<PartResult>
				readonly failedParts: ReadonlySet<WorkPart>
				readonly rateLimited: string | null
			} => ({ results: [], failedParts: new Set(), rateLimited: null }),
			(state, part) =>
				Effect.gen(function* () {
					if (state.rateLimited !== null) return state
					const attributed = errorsByPart.get(part) ?? []
					const partErrors = [...attributed, ...unattributed]
					if (partErrors.length === 0) return state
					const failed = { ...state, failedParts: new Set([...state.failedParts, part]) }
					const rowIds = Arr.map(part.rows, (row) => row.id)
					const partKind = classifyGraphqlErrors(partErrors, part.dataset.quantileNeedles)
					// Disabling is destructive (the dataset stops polling until settings/reconnect
					// re-enable it), so a "disabled"-shaped error that ISN'T attributable to this part's
					// own selection must not cascade across a batched document — one ambiguous error would
					// silently kill every healthy sibling dataset. With a single part the attribution is
					// unambiguous (exactly the old single-dataset behavior); otherwise:
					//   • expected plan-gating ("does not have access to the path/field" / "access
					//     controls") → skip this part silently and retry next round (no disable, no
					//     telemetry). Cloudflare voids the whole batched document when any one selection is
					//     gated, so an unattributed gating error tells us nothing about THIS part — treating
					//     it as a failure is exactly what floods the error pipeline with expected noise.
					//   • anything else → degrade to a retryable failure and let a properly-attributed
					//     error (or the settings probe) do the disabling.
					const ambiguousDisable =
						partKind === "disabled" && attributed.length === 0 && item.parts.length > 1
					if (
						ambiguousDisable &&
						Arr.some(partErrors, (error) => isPlanGatedMessage(error.message))
					) {
						return failed
					}
					const kind = ambiguousDisable ? "other" : partKind
					const withResult = (outcome: PollOutcome) => ({
						...failed,
						results: [...failed.results, { part, outcome }],
					})
					if (kind === "quantiles-unavailable") {
						yield* updateRows(rowIds, { quantilesAvailable: false, updatedAt: now })
						// The next round rebuilds the document without the quantile fields — retry.
						return withResult({ kind: "quantiles-downgraded" })
					}
					if (kind === "disabled") {
						// `disabled` is an expected per-plan degradation (the dataset isn't available on
						// this tenant's plan), not an incident — record health quietly and stop polling it.
						yield* recordError(rowIds, graphqlErrorMessage(partErrors), now, {
							disable: true,
						})
						return withResult({ kind: "disabled" })
					}
					if (kind === "rate-limited") {
						// Unreachable in practice — each part's error set is a subset of `result.errors`,
						// which the document-level check above already collapsed. Kept so the branch stays
						// total: a rate limit is never a per-dataset failure.
						return { ...failed, rateLimited: graphqlErrorMessage(partErrors) }
					}
					// authz / other → a genuine failure. Hand it to the org-loop seam, which records
					// health AND emits telemetry.
					return withResult(
						failedOutcome({
							scope: part.dataset.scope,
							datasetId: part.dataset.id,
							kind,
							message: graphqlErrorMessage(partErrors),
							rowIds,
						}),
					)
				}),
		)
		if (classified.rateLimited !== null) return documentRateLimited(item, classified.rateLimited)
		const results = [...classified.results]

		const cleanParts = Arr.filter(item.parts, (part) => !classified.failedParts.has(part))
		if (cleanParts.length === 0) return results
		if (result.data == null) {
			// A null data with NO errors is an upstream contract break.
			if (result.errors.length === 0) {
				return yield* decodeError("batched")
			}
			// Every error is attributed to a failed part (an unattributed one fails every part), so
			// Cloudflare voided the clean siblings' data on another part's account. The caller
			// re-queries them without it; failing them here starved them for as long as it failed.
			const voided = Arr.map(cleanParts, (part): PartResult => ({
				part,
				outcome: { kind: "voided" },
			}))
			return [...results, ...voided]
		}

		const mapContext = (row: CloudflareAnalyticsStateRow) => ({
			orgId: context.orgId,
			accountId: context.accountId,
			row,
			liveScripts: context.liveScripts,
		})
		const mappedAccount = Effect.gen(function* () {
			const envelope = yield* decodeAccountAnalyticsEnvelope(result.data).pipe(
				Effect.mapError(() => decodeError("account")),
			)
			const node = envelope.viewer.accounts?.[0]
			const targets = Arr.flatMap(cleanParts, (part) => {
				const row = part.rows[0]
				return node === undefined || row === undefined ? [] : [{ part, row, node }]
			})
			return yield* Effect.forEach(targets, ({ part, row, node }) =>
				part.dataset.mapNode(node, mapContext(row)).pipe(Effect.map((rows) => ({ part, rows }))),
			)
		})
		const mappedZone = Effect.gen(function* () {
			const envelope = yield* decodeZoneAnalyticsEnvelope(result.data).pipe(
				Effect.mapError(() => decodeError("zone")),
			)
			const nodeByTag = new Map<string, unknown>()
			for (const node of envelope.viewer.zones ?? []) {
				const tag = decodeZoneTagOption(node)
				if (Option.isSome(tag)) nodeByTag.set(tag.value.zoneTag, node)
			}
			const targets = Arr.flatMap(cleanParts, (part) =>
				Arr.flatMap(part.rows, (row) => {
					const node = nodeByTag.get(row.zoneId)
					return node === undefined ? [] : [{ part, row, node }]
				}),
			)
			return yield* Effect.forEach(targets, ({ part, row, node }) =>
				part.dataset.mapNode(node, mapContext(row)).pipe(Effect.map((rows) => ({ part, rows }))),
			)
		})
		const mapped = item.scope === "zone" ? yield* mappedZone : yield* mappedAccount
		const combined: CloudflareMetricRows = {
			sumRows: Arr.flatMap(mapped, ({ rows }) => rows.sumRows),
			gaugeRows: Arr.flatMap(mapped, ({ rows }) => rows.gaugeRows),
		}
		const ingestedFor = (part: WorkPart) =>
			Arr.reduce(
				Arr.filter(mapped, (entry) => entry.part === part),
				0,
				(sum, { rows }) => Num.sum(Num.sum(sum, rows.sumRows.length), rows.gaugeRows.length),
			)

		const emitted = yield* emitMetrics(context.ingestKey, combined, context.sourceId)
		if (typeof emitted !== "number") return documentPlanBlocked(item, emitted.refused)
		// Frontiers only advance after the gateway accepted the batch above.
		const advanced = yield* Effect.forEach(cleanParts, (part) => {
			const rowIds = Arr.map(part.rows, (row) => row.id)
			return (
				item.phase === "head"
					? advanceHead(rowIds, item.window.end, item.window.start, now)
					: advanceBackfill(rowIds, item.window.start, now)
			).pipe(
				Effect.as<PartResult>({
					part,
					outcome: { kind: "advanced", ingested: ingestedFor(part) },
				}),
			)
		})
		return [...results, ...advanced]
	})

	/** The traced chunk poll: names what it polls up front and what came of it at the end. */
	const pollDatasetChunk = Effect.fn("CloudflareAnalyticsService.pollDatasetChunk")(function* (
		item: WorkItem,
		context: DatasetContext,
		now: number,
	) {
		yield* Effect.annotateCurrentSpan(chunkSpanAttributes(item, context.accountId, now))
		const results = yield* runDatasetChunk(item, context, now)
		yield* Effect.annotateCurrentSpan(chunkOutcomeAttributes(results))
		return results
	})

	return pollDatasetChunk
}
