import { Command, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import type { PresenceState, TelemetrySignalKind } from "@maple/views/data/signal-presence"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Input } from "@maple/views/kit/Input"
import { SignalEmptyState as SharedSignalEmptyState } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Clock, Effect, Option, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { DOCS_LOCAL_MODE_SEND_TELEMETRY, MAPLE_CLOUD_SIGNUP_URL } from "../lib/links"
import { resolveRange, WIDEST_RANGE } from "../lib/time"

// The shared `SignalEmptyState` with Maple Local's on-ramp (Effect UI): this server's OTLP
// endpoint to copy, language-tailored snippets, a 1-click "Send test trace" check, and a
// bridge link to Maple Cloud.

type Content<M> = View.Content<M>

type SnippetTab = "env" | "nodejs" | "python" | "browser"

const SNIPPET_TABS: ReadonlyArray<Readonly<{ id: SnippetTab; label: string }>> = [
	{ id: "env", label: "Env" },
	{ id: "nodejs", label: "Node.js" },
	{ id: "python", label: "Python" },
	{ id: "browser", label: "Browser" },
]
const SNIPPET_VALUES = Arr.map(SNIPPET_TABS, (t) => t.id)
const SNIPPET_LABELS = Arr.map(SNIPPET_TABS, (t) => t.label)

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.String))

/** Deterministic, non-overlapping `TabsView` idBase per guide instance (stride 16, starting at 1000). */
const tabsIdBaseFor = (id: string): number => {
	let hash = 2166136261
	for (let i = 0; i < id.length; i = Num.increment(i)) {
		hash ^= Option.getOrElse(Str.charCodeAt(i)(id), () => 0)
		hash = Math.imul(hash, 16777619)
	}
	return Num.sum(1000, Num.multiply(Num.remainder(hash >>> 0, 50_000), 16))
}

type SnippetAuth = Readonly<{ needsKey: boolean; ingestKey: string }>

const snippetAuthKey = (auth: SnippetAuth): string | null => {
	if (!auth.needsKey) return null
	const trimmed = Str.trim(auth.ingestKey)
	return trimmed.length > 0 ? trimmed : "<MAPLE_LOCAL_INGEST_KEY>"
}

const shellSingleQuote = (value: string): string => `'${Str.replaceAll("'", "'\\''")(value)}'`

const otlpHeaderAssignment = (auth: SnippetAuth): string | null => {
	if (!auth.needsKey) return null
	const trimmed = Str.trim(auth.ingestKey)
	const headerValue =
		trimmed.length > 0
			? `x-maple-ingest-key=${encodeURIComponent(trimmed)}`
			: "x-maple-ingest-key=<MAPLE_LOCAL_INGEST_KEY>"
	return `OTEL_EXPORTER_OTLP_HEADERS=${shellSingleQuote(headerValue)}`
}

/** `otelEnvBlock`: `http/protobuf` spelled out, the server speaks OTLP over HTTP only. */
const otelEnvBlock = (endpoint: string, headerLine: string | null, serviceName = "my-service"): string =>
	Arr.join(
		[
			`OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}`,
			"OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
			...(headerLine !== null ? [headerLine] : []),
			`OTEL_SERVICE_NAME=${serviceName}`,
		],
		"\n",
	)

const snippetFor = (
	tab: SnippetTab,
	endpoint: string,
	auth: SnippetAuth,
): Readonly<{ label: string; code: string }> => {
	const authKey = snippetAuthKey(auth)
	const headerLine = otlpHeaderAssignment(auth)
	switch (tab) {
		case "env":
			return { label: "Environment variables", code: otelEnvBlock(endpoint, headerLine) }
		case "nodejs":
			return {
				label: "Node.js zero-code run",
				code: Arr.join(
					[
						"npm i @opentelemetry/api @opentelemetry/auto-instrumentations-node",
						`OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint} \\`,
						"OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \\",
						...(headerLine !== null ? [`${headerLine} \\`] : []),
						"OTEL_SERVICE_NAME=my-service \\",
						"node --require @opentelemetry/auto-instrumentations-node/register app.js",
					],
					"\n",
				),
			}
		case "python":
			return {
				label: "Python zero-code run",
				code: Arr.join(
					[
						"pip install opentelemetry-distro opentelemetry-exporter-otlp-proto-http",
						"opentelemetry-bootstrap -a install",
						`OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint} \\`,
						"OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \\",
						...(headerLine !== null ? [`${headerLine} \\`] : []),
						"OTEL_SERVICE_NAME=my-service \\",
						"opentelemetry-instrument python app.py",
					],
					"\n",
				),
			}
		case "browser":
			return {
				label: "Browser SDK init",
				code: Arr.join(
					[
						'import { MapleBrowser } from "@maple-dev/browser";',
						"",
						"MapleBrowser.init({",
						...(authKey !== null ? [`  ingestKey: ${encodeJsonString(authKey)},`] : []),
						`  endpoint: ${encodeJsonString(endpoint)},`,
						'  serviceName: "my-web-app",',
						"});",
					],
					"\n",
				),
			}
	}
}

const randomHex = (bytes: number): string => {
	const arr = new Uint8Array(bytes)
	crypto.getRandomValues(arr)
	return Arr.join(
		Array.from(arr, (b) => Str.padStart(2, "0")(b.toString(16))),
		"",
	)
}

const TestTraceState = Schema.Union([
	Schema.TaggedStruct("Idle", {}),
	Schema.TaggedStruct("Sending", {}),
	Schema.TaggedStruct("Sent", {}),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
])

const ConnectGuideMessage = UiSchema.TaggedEnum({
	SelectedTab: { tab: Schema.String },
	ChangedIngestKey: { value: Schema.String },
	ClickedSendTestTrace: {},
	SucceededTestTrace: {},
	NeedsIngestKey: { message: Schema.String },
	FailedTestTrace: { message: Schema.String },
})

class TestTraceNeedsKeyError extends Schema.TaggedError<TestTraceNeedsKeyError>()(
	"@maple/local/TestTraceNeedsKeyError",
	{ message: Schema.String },
) {}

class TestTraceRequestError extends Schema.TaggedError<TestTraceRequestError>()(
	"@maple/local/TestTraceRequestError",
	{ message: Schema.String },
) {}

const SendLocalTestTrace = Command.make(
	"local-ui/SendTestTrace",
	{ args: { endpoint: Schema.String, ingestKey: Schema.String } },
	({ endpoint, ingestKey }) =>
		Effect.gen(function* () {
			const http = yield* HttpClient.HttpClient
			const nowMs = yield* Clock.currentTimeMillis
			const traceId = randomHex(16)
			const spanId = randomHex(8)
			const childSpanId = randomHex(8)
			const target = `${Str.replace(/\/+$/, "")(endpoint)}/v1/traces`
			const trimmedKey = Str.trim(ingestKey)
			const baseRequest = HttpClientRequest.post(target).pipe(
				HttpClientRequest.setHeader("content-type", "application/json"),
				HttpClientRequest.bodyJsonUnsafe({
					resourceSpans: [
						{
							resource: {
								attributes: [{ key: "service.name", value: { stringValue: "maple-test" } }],
							},
							scopeSpans: [
								{
									scope: { name: "maple-local-ui" },
									spans: [
										{
											traceId,
											spanId,
											name: "GET /test",
											kind: 2,
											startTimeUnixNano: `${Num.subtract(nowMs, 40)}000000`,
											endTimeUnixNano: `${nowMs}000000`,
											attributes: [
												{
													key: "http.request.method",
													value: { stringValue: "GET" },
												},
												{ key: "http.route", value: { stringValue: "/test" } },
												{
													key: "http.response.status_code",
													value: { intValue: "200" },
												},
											],
											status: { code: 1 },
										},
										{
											traceId,
											spanId: childSpanId,
											parentSpanId: spanId,
											name: "SELECT healthcheck",
											kind: 3,
											startTimeUnixNano: `${Num.subtract(nowMs, 25)}000000`,
											endTimeUnixNano: `${Num.subtract(nowMs, 10)}000000`,
											attributes: [
												{
													key: "db.system.name",
													value: { stringValue: "postgresql" },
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
			)
			const request =
				trimmedKey.length > 0
					? HttpClientRequest.setHeader(baseRequest, "x-maple-ingest-key", trimmedKey)
					: baseRequest
			const res = yield* http.execute(request).pipe(
				Effect.timeout("10 seconds"),
				Effect.mapError((err) =>
					err._tag === "TimeoutError"
						? new TestTraceRequestError({
								message: "Timed out waiting for the local server to answer.",
							})
						: err,
				),
			)
			if (res.status === 401) {
				return yield* new TestTraceNeedsKeyError({
					message:
						trimmedKey.length > 0
							? "Ingest key rejected (401). Check your MAPLE_LOCAL_INGEST_KEY."
							: "This server requires an ingest key for /v1/traces. Enter it below to send a test trace.",
				})
			}
			if (res.status < 200 || res.status >= 300) {
				const text = yield* res.text.pipe(Effect.orElseSucceed(() => ""))
				return yield* new TestTraceRequestError({ message: text || `HTTP ${res.status}` })
			}
		}).pipe(
			// oxlint-disable-next-line effecttsgo/strict-effect-provide -- standalone widget command runs its own FetchHttpClient
			Effect.provide(FetchHttpClient.layer),
			Effect.match({
				onSuccess: () => ConnectGuideMessage.SucceededTestTrace(),
				onFailure: (err) => {
					if (err._tag === "@maple/local/TestTraceNeedsKeyError") {
						return ConnectGuideMessage.NeedsIngestKey({ message: err.message })
					}
					if (err._tag === "@maple/local/TestTraceRequestError") {
						return ConnectGuideMessage.FailedTestTrace({ message: err.message })
					}
					return ConnectGuideMessage.FailedTestTrace({ message: toLoadFailure(err).message })
				},
			}),
		),
)

const isSnippetTab = (value: string): value is SnippetTab =>
	value === "env" || value === "nodejs" || value === "python" || value === "browser"

const ConnectGuideWidget = Html.component({
	name: "LocalConnectGuide",
	props: Schema.Struct({ id: Schema.String, endpoint: Schema.String }),
	model: Schema.Struct({
		tab: Schema.String,
		testTrace: TestTraceState,
		needsKey: Schema.Boolean,
		ingestKey: Schema.String,
	}),
	message: ConnectGuideMessage,
}).make({
	init: () => ({ tab: "env", testTrace: { _tag: "Idle" }, needsKey: false, ingestKey: "" }),
	update: {
		SelectedTab: ($, { tab }) => $.evolve({ tab }),
		ChangedIngestKey: ($, { value }) => $.evolve({ ingestKey: value }),
		ClickedSendTestTrace: ($) =>
			$.model.testTrace._tag === "Sending"
				? $.model
				: $.evolve({ testTrace: { _tag: "Sending" } }).run(
						SendLocalTestTrace.make({
							endpoint: $.props.endpoint,
							ingestKey: $.model.ingestKey,
						}),
					),
		SucceededTestTrace: ($) => $.evolve({ testTrace: { _tag: "Sent" } }),
		NeedsIngestKey: ($, { message }) =>
			$.evolve({ testTrace: { _tag: "Failed", message }, needsKey: true }),
		FailedTestTrace: ($, { message }) => $.evolve({ testTrace: { _tag: "Failed", message } }),
	},
	view: (h, model) => {
		const { id, endpoint } = h.props
		const activeTab: SnippetTab = isSnippetTab(model.tab) ? model.tab : "env"
		const snippet = snippetFor(activeTab, endpoint, {
			needsKey: model.needsKey,
			ingestKey: model.ingestKey,
		})
		const { testTrace } = model
		return VStack(h, { gap: "3", className: "w-full text-left" }).children(
			CopyableField(h, {
				id: `${id}-endpoint`,
				label: "OTLP/HTTP endpoint",
				value: endpoint,
			}),
			TabsView(h, {
				idBase: tabsIdBaseFor(id),
				values: SNIPPET_VALUES,
				selected: activeTab,
				onSelect: (tab) => ConnectGuideMessage.SelectedTab({ tab }),
				variant: "underline",
				labels: SNIPPET_LABELS,
				panelClassName: "pt-2",
				panel: () => [
					VStack(h, { gap: "1" }).children(
						HStack(h, { justify: "between" }).children(
							Typography(h, { size: "xs", tone: "muted" }).children(snippet.label),
							CopyButton(h, {
								key: `${id}-${activeTab}`,
								props: {
									value: snippet.code,
									label: snippet.label,
									idleLabel: "Copy",
									iconSize: 12,
								},
							}),
						),
						h.pre
							.class(
								"overflow-x-auto rounded-md border bg-surface-sunken px-3 py-2 font-mono text-2xs leading-relaxed",
							)
							.children(snippet.code),
					),
				],
			}),
			VStack(h, {
				gap: "2",
				className: "rounded-md border border-dashed border-border px-3 py-2",
			}).children(
				HStack(h, { gap: "2", align: "center", justify: "between", wrap: true }).children(
					testTrace._tag === "Failed"
						? Typography(h, {
								size: "xs",
								tone: "error",
								as: "p",
								className: "min-w-36 flex-1",
							}).children(testTrace.message)
						: Typography(h, {
								size: "xs",
								tone: "muted",
								as: "p",
								className: "min-w-36 flex-1",
							}).children(
								testTrace._tag === "Sent"
									? "Test trace received as maple-test. Reload or open Traces."
									: "Want to verify local ingest right now?",
							),
					Button(h, { variant: "outline", size: "xs", isLoading: testTrace._tag === "Sending" }, [
						testTrace._tag === "Sent" ? "Send another" : "Send test trace",
					]).on("click", ConnectGuideMessage.ClickedSendTestTrace()),
				),
				...(model.needsKey
					? [
							Input(h, {
								id: `${id}-ingest-key`,
								size: "sm",
								type: "password",
							})
								.attr("placeholder", "Enter ingest key (x-maple-ingest-key)")
								.attr("autocomplete", "off")
								.value(model.ingestKey)
								.on("input", ({ value }) => ConnectGuideMessage.ChangedIngestKey({ value })),
						]
					: []),
			),
			model.needsKey
				? Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
						"Enter your ",
						InlineCode(h).children("MAPLE_LOCAL_INGEST_KEY"),
						" above to populate the snippets and send a test trace.",
					)
				: Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
						"No API key needed. Local Maple takes OTLP over HTTP only, so keep the protocol line (or use ",
						InlineCode(h).children("maple run -- <cmd>"),
						").",
					),
			HStack(h, { gap: "4", align: "center", wrap: true }).children(
				h.a
					.attrs({
						href: DOCS_LOCAL_MODE_SEND_TELEMETRY,
						target: "_blank",
						rel: "noopener noreferrer",
						class: "inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground active:text-foreground",
					})
					.children("OTLP setup docs"),
				h.a
					.attrs({
						href: MAPLE_CLOUD_SIGNUP_URL,
						target: "_blank",
						rel: "noopener noreferrer",
						class: "inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground active:text-foreground",
					})
					.children("Ready for production? Try Maple Cloud →"),
			),
		)
	},
})

/** The one "how to send telemetry here" block. */
export const ConnectGuide = <M>(
	h: Html.H<M>,
	options: Readonly<{ id: string; endpoint: string; note?: Content<M> | undefined }>,
) =>
	VStack(h, { gap: "2", className: "w-full text-left" }).children(
		ConnectGuideWidget(h, {
			key: `connect-guide-${options.id}`,
			props: { id: options.id, endpoint: options.endpoint },
		}),
		options.note,
	)

const sourceOf = <M>(h: Html.H<M>, signal: TelemetrySignalKind): ReadonlyArray<Content<M> | string> => {
	if (signal === "traces")
		return ["Traces come from an OpenTelemetry SDK in your app, exporting to this endpoint."]
	if (signal === "logs")
		return [
			"Logs come from an OTLP log bridge under your logger. Printing to stdout alone never reaches Maple.",
		]
	if (signal === "metrics")
		return ["Metrics come from an OpenTelemetry metric reader exporting to this endpoint."]
	return [
		"Sessions come from the browser SDK: install",
		" ",
		InlineCode(h).children("@maple-dev/browser"),
		" and call",
		" ",
		InlineCode(h).children("MapleBrowser.init()"),
		" ",
		"with this endpoint.",
	]
}

export type LocalSignalEmptyStateOptions<M> = Readonly<{
	signal: Exclude<TelemetrySignalKind, "product_events">
	noun?: string | undefined
	isFiltered?: boolean | undefined
	onClearFilters?: M | undefined
	range: string
	/** Offered until the range is already the widest. */
	onWidenRange?: M | undefined
	detail?: Content<M> | undefined
	presence: PresenceState
	nowMs: number
	/** The session's zone, for the last-seen time's card. */
	timeZone: string
	/** The connect guide's id prefix and this server's OTLP endpoint. */
	guide: Readonly<{ id: string; endpoint: string }>
}>

export const LocalSignalEmptyState = <M>(h: Html.H<M>, options: LocalSignalEmptyStateOptions<M>) => {
	const onWiden = options.range === WIDEST_RANGE ? undefined : options.onWidenRange
	return SharedSignalEmptyState(h, {
		signal: options.signal,
		noun: options.noun,
		isFiltered: options.isFiltered,
		onClearFilters: options.onClearFilters,
		filteredDescription: `Nothing in the ${resolveRange(options.range).label} window matched. Clear the filters${onWiden === undefined ? "" : " or widen the range"} to see more.`,
		filteredActions:
			onWiden === undefined
				? []
				: [Button(h, { variant: "ghost", size: "sm" }, ["Widen to 30 days"]).on("click", onWiden)],
		onWidenRange: onWiden,
		detail: options.detail,
		presence: options.presence,
		nowMs: options.nowMs,
		timeZone: options.timeZone,
		className: "h-full",
		onramp: {
			source: sourceOf(h, options.signal),
			content: [ConnectGuide(h, options.guide)],
			contentClassName: "w-full max-w-md",
		},
	})
}
