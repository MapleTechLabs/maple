import type { Html } from "effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { MetricStripLoading } from "../../kit/MetricStrip"
import { SEMCONV_MCP_URL } from "./view-data"

// The MCP pages' empty, loading, error and quiet-window states (Effect UI), ported from the Foldkit `page/mcp/view-states` (now deleted).

const SPAN_EXAMPLE: ReadonlyArray<readonly [string, string, string]> = [
	["mcp.method.name", "tools/call", ""],
	["gen_ai.tool.name", "run_sql", ""],
	["error.type", "tool_error", "# isError result"],
	["user.id", "user_42", "# users, sessions"],
	["mcp.session.id", "7f3c…", "# older servers"],
]

/** The span Maple reads, drawn as the on-ramp's example. */
const SpanExample = <M>(h: Html.H<M>) =>
	h.div
		.class(
			"w-full max-w-lg rounded-md border border-border bg-card px-4 py-3 text-left font-mono text-2xs leading-5",
		)
		.children(
			h.div.children(
				Typography(h, { tone: "foreground" }).children("tools/call run_sql"),
				h.span.class("ml-3 text-foreground-subtle").children("kind SERVER"),
			),
			Arr.map(SPAN_EXAMPLE, ([key, value, comment]) =>
				HStack(h, { gap: "3", align: "stretch", className: "pl-3" }).children(
					h.span.class("w-28 shrink-0 text-muted-foreground").children(key),
					h.span.class("w-20 shrink-0 text-foreground").children(value),
					Typography(h, { tone: "subtle" }).children(comment),
				),
			),
		)

/** The page body's frame for every empty and quiet state. */
const EmptyFrame = <M>(h: Html.H<M>) => h.div.class("border-t border-border px-(--page-gutter) py-14")

/**
 * `/mcp-servers` with no MCP spans in the window: the integration on-ramp, never demo data. Only the
 * widest window can say there are none yet.
 */
export const NoServersState = <M>(
	h: Html.H<M>,
	options: Readonly<{ onInstrument: M; window: string; widen: Widen<M> | undefined }>,
) =>
	EmptyFrame(h).children(
		Empty(h).children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "PlugIcon")),
				EmptyTitle(h).children(
					options.widen === undefined
						? "No MCP servers yet"
						: `No MCP calls in the ${options.window}`,
				),
				EmptyDescription(h).children(
					"See which tools agents call on your MCP server, which clients call them and why calls fail. Maple reads the OpenTelemetry MCP conventions, so any server that emits them shows up here.",
				),
			),
			WidenAction(h, options.widen),
			EmptyContent(h).children(
				SpanExample(h),
				HStack(h, {
					align: "center",
					justify: "center",
					wrap: true,
					className: "gap-x-4 gap-y-2",
				}).children(
					Button(h, { size: "sm" }, [
						Icon(h, "PlugIcon", { size: 14 }),
						"Instrument an MCP server",
					]).on("click", options.onInstrument),
					TextLink(h, {
						href: SEMCONV_MCP_URL,
						tone: "muted",
						size: "sm",
						className: "gap-1.5 underline-offset-4",
					})
						.attrs({ target: "_blank", rel: "noopener noreferrer" })
						.children("MCP conventions", Icon(h, "ExternalLinkIcon", { size: 12 })),
				),
			),
		),
	)

/** The server page while its first read is out. */
export const ServerLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "5", className: "pt-3" }).children(
		Skeleton(h, { className: "mx-(--page-gutter) h-8 max-w-2xl" }),
		MetricStripLoading(h),
		Skeleton(h, { className: "mx-(--page-gutter) h-56" }),
		Skeleton(h, { className: "mx-(--page-gutter) h-80" }),
	)

/** The sessions list while its first read is out: the toolbar and the table's rows. */
export const SessionsLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "3", className: "px-(--page-gutter) pt-3" }).children(
		Skeleton(h, { className: "h-8 max-w-2xl" }),
		Skeleton(h, { className: "mt-6 h-4 w-32" }),
		Arr.map(Arr.range(1, 6), () => Skeleton(h, { className: "h-9" })),
	)

/** A page body's failed read. */
export const ServerError = <M>(
	h: Html.H<M>,
	options: Readonly<{ failure: LoadFailure; onRetry: M; title?: string | undefined }>,
) =>
	h.div.class("p-4").children(
		ErrorState(h, {
			failure: options.failure,
			title: options.title ?? "Couldn't load MCP server analytics",
			onRetry: options.onRetry,
		}),
	)

export type Widen<M> = Readonly<{ onWiden: M; label: string }>

/** The quiet states' way out: a longer window, absent at the widest the page offers. */
const WidenAction = <M>(h: Html.H<M>, widen: Widen<M> | undefined) =>
	widen !== undefined &&
	EmptyContent(h).children(
		Button(h, { variant: "outline", size: "sm" }, [widen.label]).on("click", widen.onWiden),
	)

/** `executor`, `executor and Claude`, `executor, Claude and 2 more`. */
export const connectedText = (names: ReadonlyArray<string>): string =>
	names.length <= 2
		? Arr.join(names, " and ")
		: `${Arr.join(Arr.take(names, 2), ", ")} and ${Num.subtract(names.length, 2)} more`

/** The server answered nothing in the window. */
export const QuietWindow = <M>(
	h: Html.H<M>,
	options: Readonly<{
		service: string
		window: string
		/** The server sent other MCP spans (initialize, tools/list) in the window, just no tool call. */
		hasOtherSpans?: boolean | undefined
		/** Clients that connected in the window without calling a tool, most connects first. */
		connected?: ReadonlyArray<string> | undefined
		/** Absent at the widest window the page offers. */
		widen?: Widen<M> | undefined
	}>,
) =>
	EmptyFrame(h).children(
		Empty(h).children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ClockIcon")),
				EmptyTitle(h).children(`No tool calls in the ${options.window}`),
				EmptyDescription(h).children(
					options.connected !== undefined && options.connected.length > 0
						? `${connectedText(options.connected)} connected to ${options.service} but called no tool in this window.`
						: options.hasOtherSpans === true
							? `${options.service} answered MCP requests but no tool call in this window.`
							: `No MCP server span from ${options.service} in this window.`,
				),
			),
			WidenAction(h, options.widen),
		),
	)

/** A server whose spans carry no `mcp.session.id` or user: what to send so calls group into sessions. */
export const NoSessionsState = <M>(h: Html.H<M>, options: Readonly<{ service: string; onInstrument: M }>) =>
	EmptyFrame(h).children(
		Empty(h).children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "LayersIcon")),
				EmptyTitle(h).children("No sessions yet"),
				EmptyDescription(h).children(
					`${options.service} answers tool calls, but none names its user. Set user.id on every server span, from the key or token that authenticates the request, and each user's calls from one client group into sessions. A server on an older, stateful transport can record its Mcp-Session-Id as mcp.session.id instead.`,
				),
			),
			EmptyContent(h).children(
				SpanExample(h),
				Button(h, { variant: "outline", size: "sm" }, [
					"MCP conventions",
					Icon(h, "ExternalLinkIcon", { size: 12 }),
				]).on("click", options.onInstrument),
			),
		),
	)

/** A session id with no request from the server in the window. */
export const SessionNotFound = <M>(
	h: Html.H<M>,
	options: Readonly<{ service: string; window: string; widen?: Widen<M> | undefined }>,
) =>
	EmptyFrame(h).children(
		Empty(h).children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ClockIcon")),
				EmptyTitle(h).children(`No requests in the ${options.window}`),
				EmptyDescription(h).children(
					`No request in this session reached ${options.service} in this window. It may have run earlier.`,
				),
			),
			WidenAction(h, options.widen),
		),
	)
