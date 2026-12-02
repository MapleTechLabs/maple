// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { PresenceState, TelemetrySignalKind } from "@maple/views/data/signal-presence"
import { Button } from "@maple/views/kit/Button"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { SignalEmptyState as SharedSignalEmptyState } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { DOCS_LOCAL_MODE_SEND_TELEMETRY } from "../../lib/links"
import { resolveRange, WIDEST_RANGE } from "../../lib/time"

// The shared `SignalEmptyState` with Maple Local's on-ramp (Effect UI), as
// `page/kit/signal-empty-state` and `page/kit/connect-guide`: this server's OTLP endpoint to copy.
// The copy buttons own their status, so the page keeps no copies record.

type Content<M> = View.Content<M>

/** `otelEnvBlock`: `http/protobuf` spelled out, the server speaks OTLP over HTTP only. */
const otelEnvBlock = (endpoint: string, serviceName = "my-service"): string =>
	Arr.join(
		[
			`OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}`,
			"OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
			`OTEL_SERVICE_NAME=${serviceName}`,
		],
		"\n",
	)

/** The one "how to send telemetry here" block. */
export const ConnectGuide = <M>(
	h: Html.H<M>,
	options: Readonly<{ id: string; endpoint: string; note?: Content<M> | undefined }>,
) => {
	const env = otelEnvBlock(options.endpoint)
	return VStack(h, { gap: "3", className: "w-full text-left" }).children(
		CopyableField(h, {
			id: `${options.id}-endpoint`,
			label: "OTLP/HTTP endpoint",
			value: options.endpoint,
		}),
		VStack(h, { gap: "1" }).children(
			HStack(h, { justify: "between" }).children(
				Typography(h, { size: "xs", tone: "muted" }).children("Exporter environment"),
				CopyButton(h, {
					key: `${options.id}-env`,
					props: { value: env, label: "Environment variables", idleLabel: "Copy", iconSize: 12 },
				}),
			),
			h.pre
				.class(
					"overflow-x-auto rounded-md border bg-surface-sunken px-3 py-2 font-mono text-2xs leading-relaxed",
				)
				.children(env),
		),
		Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
			"No API key needed. Local Maple takes OTLP over HTTP only, so keep the protocol line: .NET and the Python distro default to gRPC.",
		),
		options.note,
		h.a
			.attrs({
				href: DOCS_LOCAL_MODE_SEND_TELEMETRY,
				target: "_blank",
				rel: "noopener noreferrer",
				class: "inline-block self-start text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground active:text-foreground",
			})
			.children("OTLP setup docs"),
	)
}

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
