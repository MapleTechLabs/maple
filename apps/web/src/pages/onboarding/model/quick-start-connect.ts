import {
	Number as Num,
	Clock,
	Effect,
	Option,
	Schema,
	Stream,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { ingestUrl } from "../../../platform/ingest-url"
import { TEST_TRACE_SERVICE } from "../../../kit/own-services"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { LoadFailure } from "@maple/views/data/load-failure"
import { backoffPollTicks, type Presence } from "../../../data/poll"
import { IntegrationStatuses } from "../../../data/integration-statuses"
import { type StackPlatform } from "./onboarding-stack"
import * as CopyButton from "@maple/views/kit/copy-button.helpers"
import * as AgentHandoff from "../../../kit/agent-handoff"
import * as Tabs from "@maple/views/kit/tabs.helpers"
import { readQuery } from "../../../queries/define"
import { ListSources } from "../../../queries/sources"
import { SignalPresences } from "@maple/views/data/signal-presence"

// The connect step's state: the ingest key for the coding-agent prompt and SDK snippets, whether data
// is arriving, and which picked providers are already connected. All of it is re-read while the step shows.

/** Providers with an integration status of their own; every platform also counts its sources. */
const STATUS_PROVIDERS = ["cloudflare", "railway", "supabase", "planetscale"] as const

type StatusProvider = (typeof STATUS_PROVIDERS)[number]

const isStatusProvider = (platform: StackPlatform): platform is StatusProvider =>
	Arr.some(STATUS_PROVIDERS, (provider) => provider === platform)

/** The "Send test trace" button: one span posted from this page, before any app is wired up. */
export const TestTrace = Schema.Union([
	Schema.TaggedStruct("Idle", {}),
	Schema.TaggedStruct("Sending", {}),
	Schema.TaggedStruct("Sent", {}),
	/** `message` is what ingest answered, which names the other region for a key from there. */
	Schema.TaggedStruct("Failed", { message: Schema.String }),
])

export type TestTrace = typeof TestTrace.Type

export const ConnectMessage = defineMessageUnion({
	SucceededLoadKeys: { privateKey: Schema.NullOr(Schema.String), publicKey: Schema.String },
	FailedLoadKeys: {},
	LoadedPresence: { result: Schema.Result(SignalPresences, LoadFailure) },
	LoadedConnected: { connected: Schema.Record(Schema.String, Schema.Boolean) },
	ElapsedPoll: {},
	ElapsedAgentPoll: {},
	ClickedSendTestTrace: { apiKey: Schema.String },
	SucceededSendTestTrace: {},
	FailedSendTestTrace: { message: Schema.String },
	GotSetupTabsMessage: { message: Tabs.Message },
	GotPackageTabsMessage: { message: Tabs.Message },
	GotSnippetCopyMessage: { snippet: Schema.String, message: CopyButton.Message },
	ClickedCopySetupLink: {},
	GotAgentMessage: { message: AgentHandoff.Message },
})

export type ConnectMessage = typeof ConnectMessage.Type

/** 5 s polls for ten minutes of setup, then 30 s ones, stopping after an hour of visible time. */
const FAST_POLLS = 120

const SLOW_POLLS = 100

const hex = (bytes: Uint8Array): string =>
	Arr.join(
		Arr.map(Array.from(bytes), (byte) => Str.padStart(2, "0")(byte.toString(16))),
		"",
	)

const IngestFailure = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })

const PartialSuccess = Schema.Struct({
	partialSuccess: Schema.Struct({
		rejectedSpans: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
		errorMessage: Schema.optionalKey(Schema.String),
	}),
})

/** One server span as OTLP/JSON, sent with the org's key the way an SDK would. */
export const sendTestTrace = (apiKey: string) =>
	Effect.gen(function* () {
		const random = yield* SecureRandom.SecureRandom
		const traceBytes = yield* random.randomBytes(16)
		const spanBytes = yield* random.randomBytes(8)
		const childBytes = yield* random.randomBytes(8)
		const traceId = hex(traceBytes)
		const spanId = hex(spanBytes)
		const childSpanId = hex(childBytes)
		const nowMs = yield* Clock.currentTimeMillis
		const client = yield* HttpClient.HttpClient
		// No `b3`/`traceparent`: ingest's CORS does not list `b3`, so the preflight would fail, and
		// the user's test trace has nothing to do with this page's own trace.
		const response = yield* Effect.provideService(
			HttpClient.TracerPropagationEnabled,
			false,
		)(
			client.execute(
				HttpClientRequest.post(`${ingestUrl}/v1/traces`).pipe(
					HttpClientRequest.bearerToken(apiKey),
					HttpClientRequest.bodyJsonUnsafe({
						resourceSpans: [
							{
								resource: {
									attributes: [
										{
											key: "service.name",
											value: { stringValue: TEST_TRACE_SERVICE },
										},
									],
								},
								scopeSpans: [
									{
										scope: { name: "maple-onboarding" },
										spans: [
											{
												traceId,
												spanId,
												name: "GET /test",
												kind: 2,
												startTimeUnixNano: `${Num.subtract(nowMs, 120)}000000`,
												endTimeUnixNano: `${nowMs}000000`,
												attributes: [
													{
														key: "http.request.method",
														value: { stringValue: "GET" },
													},
													{
														key: "http.route",
														value: { stringValue: "/test" },
													},
													{
														key: "http.response.status_code",
														value: { intValue: "200" },
													},
												],
												status: { code: 1 },
											},
											// A child span, so the Traces page's "hide single-span noise" default shows it.
											{
												traceId,
												spanId: childSpanId,
												parentSpanId: spanId,
												name: "SELECT orders",
												kind: 3,
												startTimeUnixNano: `${Num.subtract(nowMs, 100)}000000`,
												endTimeUnixNano: `${Num.subtract(nowMs, 40)}000000`,
												attributes: [
													{
														key: "db.system.name",
														value: { stringValue: "postgresql" },
													},
													{
														key: "db.operation.name",
														value: { stringValue: "SELECT" },
													},
													{
														key: "db.collection.name",
														value: { stringValue: "orders" },
													},
												],
												status: { code: 1 },
											},
										],
									},
								],
							},
						],
					}),
				),
			),
		)
		if (response.status >= 200 && response.status < 300) {
			// OTLP answers 200 with `partialSuccess` when it dropped spans.
			const partial = yield* Effect.option(HttpClientResponse.schemaBodyJson(PartialSuccess)(response))
			return Option.match(
				Option.filter(partial, (body) => Number(body.partialSuccess.rejectedSpans ?? "0") > 0),
				{
					onNone: () => ConnectMessage.SucceededSendTestTrace(),
					onSome: (body) =>
						ConnectMessage.FailedSendTestTrace({
							message: body.partialSuccess.errorMessage ?? "Ingest dropped the test trace.",
						}),
				},
			)
		}
		const failure = yield* Effect.option(HttpClientResponse.schemaBodyJson(IngestFailure)(response))
		return ConnectMessage.FailedSendTestTrace({
			message: Option.match(failure, {
				onNone: () => `Ingest answered ${response.status}.`,
				onSome: (body) => body.error.message,
			}),
		})
	}).pipe(
		Effect.timeout("10 seconds"),
		Effect.orElseSucceed(() =>
			ConnectMessage.FailedSendTestTrace({ message: `Couldn't reach ${ingestUrl}.` }),
		),
		Effect.catchDefect(() =>
			Effect.succeed(ConnectMessage.FailedSendTestTrace({ message: `Couldn't reach ${ingestUrl}.` })),
		),
	)

/**
 * Each picked platform's `connected`, read fresh: its integration status where it has one, or any
 * source of its platform (a push source, an AWS account, a scrape target). A read that fails is left out.
 */
export const loadConnected = (orgId: string, platforms: ReadonlyArray<StackPlatform>) =>
	Effect.gen(function* () {
		const statuses = yield* IntegrationStatuses
		const options = { refresh: true, orgId }
		const connectedOf = <E>(status: Effect.Effect<{ readonly connected: boolean }, E>) =>
			Effect.option(Effect.map(status, (read) => read.connected))
		const read = (provider: StatusProvider): Effect.Effect<Option.Option<boolean>> =>
			provider === "cloudflare"
				? connectedOf(statuses.cloudflare(options))
				: provider === "railway"
					? connectedOf(statuses.railway(options))
					: provider === "supabase"
						? connectedOf(statuses.supabase(options))
						: connectedOf(statuses.planetscale(options))
		const [entries, maybeSources] = yield* Effect.all(
			[
				Effect.forEach(
					Arr.filter(platforms, isStatusProvider),
					(provider) =>
						Effect.map(read(provider), (isConnected): ReadonlyArray<readonly [string, boolean]> =>
							Option.match(isConnected, {
								onNone: () => [],
								onSome: (value) => [[provider, value]],
							}),
						),
					{ concurrency: "unbounded" },
				),
				readQuery(ListSources, { orgId }, true).pipe(Effect.option),
			],
			{ concurrency: "unbounded" },
		)
		const byStatus: Readonly<Record<string, boolean>> = Rec.fromEntries(entries.flat())
		const connected = Rec.fromEntries(
			Arr.flatMap(platforms, (platform): ReadonlyArray<readonly [string, boolean]> => {
				const hasSource = Option.map(maybeSources, (sources) =>
					Arr.some(sources, (source) => source.platform === platform),
				)
				const status = byStatus[platform]
				return status === undefined && Option.isNone(hasSource)
					? []
					: [[platform, status === true || Option.getOrElse(hasSource, () => false)]]
			}),
		)
		return ConnectMessage.LoadedConnected({ connected })
	})

/**
 * The poll's ticks while the step shows. A hidden or offline tab skips them and reads at once on
 * return; the step reopening (connect to live) keeps this one poll rather than starting another.
 */
export const connectPollTicks = (presence?: Presence): Stream.Stream<void> =>
	Stream.take(
		backoffPollTicks("5 seconds", FAST_POLLS, "30 seconds", presence),
		Num.sum(FAST_POLLS, SLOW_POLLS),
	)

/**
 * An open run's reads, from the copy that started it: 5 s for ten minutes, then 30 s until the run
 * closes (it takes reports for a day), paused while the tab is hidden. Its expiry is read too.
 */
export const agentRunPollTicks = (presence?: Presence): Stream.Stream<void> =>
	backoffPollTicks("5 seconds", FAST_POLLS, "30 seconds", presence)
