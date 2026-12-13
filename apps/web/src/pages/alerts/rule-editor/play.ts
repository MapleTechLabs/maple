// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The rule editor as a Play: its own Commands, Queries and children run for real over a backend
 * held in memory. Only the edges are stood in for: the v2 API behind `HttpClient`, the rows the
 * sync delivers, and what only a browser has (the chart runtime, theme colours, the session).
 */
import { floor } from "@maple/math"
import {
	alertThresholdLegacyFields,
	publicHttpErrorBody,
	QueryEngineValidationError,
	UNGROUPED_GROUP_KEY,
} from "@maple/domain/http"
import {
	AlertRulePublicId,
	fromV2Threshold,
	MapleApiV2,
	PublicIdPrefixes,
	encodePublicId,
	V2AlertRule,
	V2AlertRuleMutationResponse,
	V2AlertRulePreviewParams,
	V2AlertRulePreviewResult,
	V2AlertRuleUpdateParams,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { type AlertDestinationRow, v2AlertRuleToRow } from "@maple/web-data/collections/alerts"
import { TestHost } from "effect/ui/testing"
import {
	DateTime,
	Number as Num,
	Array as Arr,
	Context,
	Effect,
	Layer,
	Option,
	Ref,
	Schema,
	Stream,
	String as Str,
	SubscriptionRef,
} from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { TestClock } from "effect/testing"
import { appRequestsLayer } from "../../../app-requests"
import { ListChatConnectors, RefreshChatConnectors } from "../../../kit/destination-dialog/data"
import { NOW, ORG, ruleId } from "../../../kit/alert-test-rows"
import { Inbox, type IslandReport, Outbox } from "../../../outbox"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { ListAlertFlows, RefreshAlertFlows } from "../../../queries/alert-flows"
import { RulePreview } from "../../../queries/alerts-core"
import { AlertDestinationRows } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import {
	ListEscalationChains,
	ListMetricOptions,
	ReadAutocompleteLookups,
	ReadMetricKeys,
	SourceDashboard,
} from "../../../queries/rule-editor"
import { ReadSessionGrants } from "../../../queries/session-grants"
import type { AlertsCreateSearch } from "../../../route/search"
import { ruleEditorFixtureProps } from "./fixtures"
import { ruleEditorWriteLayers } from "./messages"

/** A rule as the v2 API answers it on the wire: what the tests seed and read back. */
export type WireRule = typeof V2AlertRule.Encoded

/** One request the fake API received: its parsed JSON body and the status it answered. */
export type ApiRequest = Readonly<{ method: string; path: string; status: number; body: Schema.Json }>

/** How the fake warehouse answers a preview: a line over the asked range, or the query failing. */
export type PreviewAnswer = Readonly<{ _tag: "Series" }> | Readonly<{ _tag: "Failed"; message: string }>

export type Seed = Readonly<{
	rules?: ReadonlyArray<WireRule>
	destinations?: ReadonlyArray<AlertDestinationRow>
	preview?: PreviewAnswer
}>

/** The wire id (`alrt_...`, `dest_...`) of a stored row's id. */
const publicRuleId = (id: string) => encodePublicId(PublicIdPrefixes.alertRule, id)
export const publicDestinationId = (id: string) => encodePublicId(PublicIdPrefixes.alertDestination, id)

/** A stored error-rate rule as the API answers it, one critical tier and no destinations. */
export const wireRule = (n: number, fields: Partial<WireRule> = {}): WireRule => ({
	id: publicRuleId(ruleId(n)),
	object: "alert_rule",
	name: `Rule ${n}`,
	notes: null,
	notification_template: null,
	enabled: true,
	severity: "critical",
	thresholds: [
		{
			severity: "critical",
			value: 0.05,
			upper: null,
			recovery_value: null,
			destination_ids: [],
			escalation_chain_id: null,
		},
	],
	service_names: [],
	exclude_service_names: [],
	environments: [],
	tags: [],
	group_by: null,
	signal_type: "error_rate",
	comparator: "gt",
	threshold: 0.05,
	threshold_upper: null,
	window_minutes: 5,
	evaluation_interval_minutes: null,
	slowed_interval_minutes: null,
	slowed_at: null,
	minimum_sample_count: 0,
	consecutive_breaches_required: 2,
	breaches_out_of: null,
	consecutive_healthy_required: 2,
	renotify_interval_minutes: 30,
	apdex_threshold_ms: null,
	query_builder_draft: null,
	raw_query_sql: null,
	raw_query_reducer: null,
	destination_ids: [],
	no_data_behavior: "skip",
	alert_on_no_data: false,
	last_evaluation_error: null,
	last_evaluation_error_kind: null,
	last_evaluated_at: null,
	last_scheduled_at: null,
	created_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, 86_400_000))),
	updated_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, 86_400_000))),
	created_by: "user_ada",
	updated_by: "user_ada",
	...fields,
})

const decodeRule = Schema.decodeUnknownSync(V2AlertRule)
const encodeRule = Schema.encodeSync(V2AlertRuleMutationResponse)

/** The org's alert data and what the page sent out, for one test. */
export class Backend extends Context.Service<
	Backend,
	{
		readonly rules: SubscriptionRef.SubscriptionRef<ReadonlyArray<V2AlertRule>>
		readonly destinations: ReadonlyArray<AlertDestinationRow>
		readonly preview: Ref.Ref<PreviewAnswer>
		readonly requests: Ref.Ref<ReadonlyArray<ApiRequest>>
		readonly reports: Ref.Ref<ReadonlyArray<IslandReport>>
	}
>()("@maple/web/test/RuleEditorBackend") {
	static readonly layer = (seed: Seed) =>
		Layer.effect(
			this,
			Effect.gen(function* () {
				return {
					rules: yield* SubscriptionRef.make<ReadonlyArray<V2AlertRule>>(
						Arr.map(seed.rules ?? [], (rule) => decodeRule(rule)),
					),
					destinations: seed.destinations ?? [],
					preview: yield* Ref.make<PreviewAnswer>(seed.preview ?? { _tag: "Series" }),
					requests: yield* Ref.make<ReadonlyArray<ApiRequest>>([]),
					reports: yield* Ref.make<ReadonlyArray<IslandReport>>([]),
				}
			}),
		)
}

/** Every stored rule on the wire, as `GET /v2/alerts/rules/:id` would answer each. */
export const storedRules = Effect.gen(function* () {
	const { rules } = yield* Backend
	const stored = yield* SubscriptionRef.get(rules)
	return Arr.map(stored, (rule) => encodeRule(rule))
})

/** The API requests so far, oldest first; `method` narrows them. */
export const apiRequests = (method?: string) =>
	Effect.gen(function* () {
		const { requests } = yield* Backend
		const sent = yield* Ref.get(requests)
		return method === undefined ? sent : Arr.filter(sent, (request) => request.method === method)
	})

/** What the page reported to the root: navigations, toasts and its chrome. */
export const islandReports = Effect.gen(function* () {
	const { reports } = yield* Backend
	return yield* Ref.get(reports)
})

/** Changes how the fake warehouse answers the previews asked from now on. */
export const answerPreviews = (answer: PreviewAnswer) =>
	Effect.gen(function* () {
		const { preview } = yield* Backend
		yield* Ref.set(preview, answer)
	})

/** A live query's answer: the value now, with the stream left open as a sync leaves it. */
const live = <A>(value: A) => Stream.concat(Stream.make(value), Stream.never)

const backend = Effect.service(Backend)

/** The synced tables the page reads, delivered from the backend the fake API writes to. */
const syncLayers = Layer.mergeAll(
	AlertRuleRows.toLayer(
		Effect.map(
			backend,
			({ rules }) =>
				({ orgId }: { readonly orgId: string }) =>
					Stream.map(SubscriptionRef.changes(rules), (stored) => ({
						_tag: "Rows" as const,
						rows: Arr.map(stored, (rule) => v2AlertRuleToRow(orgId, rule)),
					})),
		),
	),
	AlertDestinationRows.toLayer(
		Effect.map(
			backend,
			({ destinations }) =>
				() =>
					live(destinations),
		),
	),
	AlertRuleStateRows.toLayer(() => live([])),
	AlertIncidentRows.toLayer(() => live({ _tag: "Rows" as const, rows: [] })),
	SourceDashboard.toLayer(() => Stream.never),
)

/** What only a browser, a session or the warehouse's own endpoints answer; no test reads them. */
const browserLayers = Layer.mergeAll(
	ReadSessionGrants.toLayer(() => Effect.succeed(Policy.allPermissions)),
	ReadAutocompleteLookups.toLayer(() => Effect.succeed({})),
	ListMetricOptions.toLayer(() => Effect.never),
	ReadMetricKeys.toLayer(() => Effect.never),
	LoadChartRuntime.toLayer(() => Effect.succeed({})),
	ReadThemeColors.toLayer(() => live({})),
)

type Answer = Readonly<{ status: number; body: unknown }>

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodeUpdate = Schema.decodeUnknownOption(V2AlertRuleUpdateParams)
const encodeUpdate = Schema.encodeSync(V2AlertRuleUpdateParams)
const decodePreview = Schema.decodeUnknownOption(V2AlertRulePreviewParams)
const encodePreview = Schema.encodeSync(V2AlertRulePreviewResult)
const encodeRuleId = Schema.encodeSync(AlertRulePublicId)

const ok = (body: unknown): Answer => ({ status: 200, body })
const NOT_FOUND: Answer = { status: 404, body: { error: { message: "No such route or resource" } } }
// A body the real schema refuses: the page sent something the API would not take.
const UNPROCESSABLE: Answer = { status: 422, body: { error: { message: "The body does not decode" } } }

const HOUR_MS = 3_600_000

/** PATCH as the API applies it: the named fields replaced, the single-tier fields rederived. */
const patched = (rule: V2AlertRule, patch: V2AlertRuleUpdateParams): V2AlertRule => {
	const next = decodeRule({ ...encodeRule(rule), ...encodeUpdate(patch) })
	const legacy = alertThresholdLegacyFields(Arr.map(next.thresholds, fromV2Threshold))
	return {
		...next,
		severity: legacy.severity,
		threshold: legacy.threshold,
		threshold_upper: legacy.thresholdUpper,
		destination_ids: legacy.destinationIds,
		// As the API compiles it (`AlertRuleModel`): never kept from the old rule.
		no_data_behavior: next.alert_on_no_data
			? "alert"
			: next.signal_type === "throughput" && (next.comparator === "lt" || next.comparator === "lte")
				? "zero"
				: "skip",
	}
}

const updateRule = (id: string, body: unknown) =>
	Effect.gen(function* () {
		const { rules } = yield* Backend
		const stored = yield* SubscriptionRef.get(rules)
		const rule = Arr.findFirst(stored, (each) => encodeRuleId(each.id) === id)
		const patch = decodeUpdate(body)
		if (Option.isNone(rule)) return NOT_FOUND
		if (Option.isNone(patch)) return UNPROCESSABLE
		const next = patched(rule.value, patch.value)
		yield* SubscriptionRef.set(
			rules,
			Arr.map(stored, (each) => (each.id === next.id ? next : each)),
		)
		return ok(encodeRule(next))
	})

// One check of the SQL, as the API times it for a raw query rule.
const QUERY_TIMING = {
	elapsed_ms: 120,
	failure: null,
	probe_limit_ms: 25_000,
	interval_minutes: 5,
	limit_ms: 15_000,
	fits_interval_minutes: [1, 5, 10, 15, 30, 60],
} as const

const previewRule = (body: unknown) =>
	Effect.gen(function* () {
		const { preview } = yield* Backend
		const answer = yield* Ref.get(preview)
		const params = decodePreview(body)
		if (Option.isNone(params)) return UNPROCESSABLE
		const { rule, start_time, end_time } = params.value
		if (rule.thresholds === undefined) return UNPROCESSABLE
		if (answer._tag === "Failed") {
			const error = new QueryEngineValidationError({ message: answer.message, details: [] })
			return { status: 400, body: { error: publicHttpErrorBody(error) } }
		}
		const start = toEpochMs(start_time)
		const primary = Arr.headNonEmpty(rule.thresholds)
		// A healthy line: a point an hour over the asked range, each half the lowest tier's value.
		const points = Arr.makeBy(
			floor(Num.divideUnsafe(Num.subtract(toEpochMs(end_time), start), HOUR_MS)),
			(hour) => ({
				bucket: DateTime.formatIso(
					DateTime.makeUnsafe(Num.sum(start, Num.multiply(Num.increment(hour), HOUR_MS))),
				),
				value: Num.divideUnsafe(primary.value, 2),
				sample_count: 120,
				status: "healthy" as const,
			}),
		)
		return ok(
			encodePreview({
				object: "alert_rule.preview",
				bucket_seconds: Num.divideUnsafe(HOUR_MS, 1000),
				window_minutes: rule.window_minutes,
				threshold: primary.value,
				threshold_upper: primary.upper,
				thresholds: rule.thresholds,
				comparator: rule.comparator,
				truncated_to_start: null,
				series: [{ group_key: UNGROUPED_GROUP_KEY, points }],
				would_fire: [],
				...(rule.signal_type === "raw_query" ? { query_timing: QUERY_TIMING } : undefined),
			}),
		)
	})

const RULES = "/v2/alerts/rules"
const EMPTY_LIST = { object: "list", data: [], has_more: false, next_cursor: null }

/** The routes the editor calls; anything else is a 404 the recorded requests show. */
const route = (method: string, path: string, body: unknown): Effect.Effect<Answer, never, Backend> => {
	if (method === "GET" && path === "/v2/alerts/escalation_chains") return Effect.succeed(ok(EMPTY_LIST))
	if (method === "GET" && path === "/v2/integrations/chat_connectors")
		return Effect.succeed(ok({ object: "chat_connector_list", data: [] }))
	if (method === "POST" && path === `${RULES}/preview`) return previewRule(body)
	if (method === "PATCH" && Str.startsWith(`${RULES}/`)(path))
		return updateRule(Str.slice(Num.increment(RULES.length))(path), body)
	return Effect.succeed(NOT_FOUND)
}

/** The JSON a request carried, or null: the API client sends every body as JSON bytes. */
const bodyOf = (request: HttpClientRequest.HttpClientRequest) =>
	request.body._tag === "Uint8Array"
		? Option.getOrNull(decodeJson(new TextDecoder().decode(request.body.body)))
		: null

/** The v2 API over HTTP, answered from the backend: requests and responses cross the real codecs. */
const apiLayer = Layer.effect(
	MapleApiV2Client,
	HttpApiClient.make(MapleApiV2, { baseUrl: "https://api.test" }),
).pipe(
	Layer.provide(
		Layer.effect(
			HttpClient.HttpClient,
			Effect.map(backend, (service) =>
				HttpClient.make((request, url) =>
					Effect.gen(function* () {
						const body = bodyOf(request)
						const { method } = request
						const answered = yield* route(method, url.pathname, body)
						yield* Ref.update(
							service.requests,
							Arr.append({ method, path: url.pathname, status: answered.status, body }),
						)
						const response = Response.json(answered.body, { status: answered.status })
						return HttpClientResponse.fromWeb(request, response)
					}).pipe(Effect.provideService(Backend, service)),
				),
			),
		),
	),
)

/** The root's side of the page's outbox: every report kept for the test to read. */
const outboxLayer = Layer.effect(
	Outbox,
	Effect.map(backend, ({ reports }) => ({
		report: (report: IslandReport) => Ref.update(reports, Arr.append(report)),
	})),
)

/** The page's own reads and writes, real, over the fake API; then the synced rows and the browser. */
const pageLayer = Layer.mergeAll(
	ListChatConnectors.layer,
	RefreshChatConnectors.layer,
	ListEscalationChains.layer,
	RulePreview.layer,
	ListAlertFlows.layer,
	RefreshAlertFlows.layer,
	...ruleEditorWriteLayers,
	...appRequestsLayer,
	syncLayers,
	browserLayers,
).pipe(
	Layer.provide(apiLayer),
	// The root's two channels: what the page reports is kept, and the root tells it nothing.
	Layer.provideMerge(Layer.mergeAll(outboxLayer, Inbox.empty)),
	Layer.provideMerge(TestHost.layer()),
	Layer.provideMerge(TestClock.layer()),
)

/** The page's props for a visit to `/alerts/create` with `search`. */
export const editorProps = (search: typeof AlertsCreateSearch.Type = {}) =>
	ruleEditorFixtureProps(ORG, { search })

/** One page load at `NOW`: a fresh host and fresh app layers over the test's backend. */
export const visit = <A, E, R>(steps: Effect.Effect<A, E, R>) =>
	// @effect-diagnostics-next-line strictEffectProvide:off -- a page load is the entry point
	Effect.andThen(TestClock.setTime(NOW), steps).pipe(Effect.scoped, Effect.provide(pageLayer))

/** Runs a test over a backend holding `seed`. */
export const run = <A, E>(seed: Seed, test: Effect.Effect<A, E, Backend>) =>
	Effect.runPromise(Effect.provide(test, Backend.layer(seed)))
