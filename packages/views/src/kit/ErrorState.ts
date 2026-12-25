import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Number as Num, Option, Schema, String as Str } from "effect"
import type { LoadFailure } from "../data/load-failure"
import {
	autoRetryMessage,
	FAILURE_KIND_TINT,
	type FailureKind,
	failureCategory,
	failureKind,
	failureSentence,
	formatRetryAfterSeconds,
	networkAutoRetryProbes,
	RETRY_SOON_ENDING,
	retryAfterHint,
	shouldAppendFallbackRecovery,
} from "./error-state.helpers"
import { Button, LinkButton } from "./Button"
import { EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./Empty"
import { Icon } from "./Icon"

// The error state (Effect UI): a failure's glyph, sentence and retry, drawn as `../ui/error-state`.
// `onRetry` is the message the Try again button sends; a retryable failure also probes on its own.

export {
	autoRetryMessage,
	failureCategory,
	failureKind,
	failureSentence,
	type FailureCategory,
	type FailureKind,
} from "./error-state.helpers"

export type ErrorStateOptions<M> = Readonly<{
	failure: LoadFailure
	title?: string | undefined
	/** The message Try again and the auto-retry send. */
	onRetry?: M | undefined
	/** Keep the auto-retry but draw no button: a page-level strip already offers Try again. */
	hidesRetryButton?: boolean | undefined
	/** Replaces the failure's own message, when it names another subject than this one. */
	message?: string | undefined
	/** `quiet`: one muted line (the title) under a page-level error that already explains it. */
	variant?: "panel" | "row" | "inline" | "quiet" | undefined
	/** `quiet` alone: the message follows the title in sight, cut off where the line ends. */
	hasVisibleMessage?: boolean | undefined
	/** Overrides the glyph `failureKind` derives from the failure. */
	kind?: FailureKind | undefined
	/** A sentence after the message, e.g. what the failure leaves untouched. */
	note?: string | undefined
	/** A way forward that does not need the load, drawn beside Try again. */
	secondaryAction?: Readonly<{ label: string; onClick: M }> | undefined
	className?: string | undefined
}>

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Network auto-retry on the element: each probe is the caller's retry message. */
export const NetworkAutoRetry = Mount.makeStream(
	"NetworkAutoRetry",
	{
		args: {
			retryKey: Schema.String,
			minDelayMs: Schema.optionalKey(Schema.Number),
			retryAt: Schema.optionalKey(Schema.String),
		},
	},
	(_node: Element, { retryKey, minDelayMs, retryAt }) =>
		networkAutoRetryProbes(retryKey, () => retryKey, { minDelayMs, retryAt }),
)

const TickSvg = <M>(h: Html.H<M>, size: number) =>
	h.svg.attrs({
		width: `${size}`,
		height: `${size}`,
		viewBox: "0 0 12 12",
		fill: "none",
		"aria-hidden": "true",
	})

/** The inline and row variants' small marks: a funnel (`fixable`), a lock (`access`), a signal break (`outage`). */
const KindTick = <M>(h: Html.H<M>, kind: FailureKind, size: number) => {
	switch (kind) {
		case "fixable":
			return TickSvg(h, size).children(
				h.path.attrs({
					d: "M1.5 2.5h9L7 6.5v3l-2 1v-4z",
					stroke: "currentColor",
					"stroke-width": "1.25",
					"stroke-linejoin": "round",
				}),
			)
		case "access":
			return TickSvg(h, size).children(
				h.path.attrs({
					d: "M4 5.5V4a2 2 0 0 1 4 0v1.5",
					stroke: "currentColor",
					"stroke-width": "1.25",
				}),
				h.rect.attrs({
					x: "2.5",
					y: "5.5",
					width: "7",
					height: "5",
					rx: "1",
					stroke: "currentColor",
					"stroke-width": "1.25",
				}),
			)
		case "outage":
			return TickSvg(h, size).children(
				h.polyline.attrs({
					points: "1,7 3,6 5,7.5 6.5,6",
					fill: "none",
					stroke: "currentColor",
					"stroke-width": "1.5",
					"stroke-linecap": "round",
					"stroke-linejoin": "round",
				}),
				h.circle.attrs({ cx: "7.5", cy: "6", r: "1.25", fill: "currentColor" }),
				h.line.attrs({
					x1: "9.5",
					y1: "6",
					x2: "11.5",
					y2: "6",
					stroke: "currentColor",
					"stroke-width": "1.25",
					"stroke-dasharray": "1.5 1.75",
					"stroke-linecap": "round",
					opacity: "0.6",
				}),
			)
	}
}

/** The kind's mark on its tint: 12px in a 20px chip inline, 16px in a 28px chip in a row. */
const KindChip = <M>(h: Html.H<M>, kind: FailureKind, isRow: boolean) =>
	h.span
		.attrs({
			class: cn(
				"flex shrink-0 items-center justify-center rounded-md",
				isRow ? "size-7" : "size-5",
				FAILURE_KIND_TINT[kind],
			),
			"aria-hidden": "true",
		})
		.children(KindTick(h, kind, isRow ? 16 : 12))

export const ErrorState = <M>(h: Html.H<M>, options: ErrorStateOptions<M>) => {
	const { failure, onRetry, secondaryAction } = options
	const heading = options.title ?? failure.title
	const isRefreshRecovery = failure.recovery === "refresh"
	const isStaleChunk = failure.code === "stale_chunk"
	const canRetry = onRetry !== undefined && (failure.recovery === "retry" || isRefreshRecovery)
	// Outdated page code only goes away with the document, so the caller's retry cannot help. A caller
	// that offers "Reload page" itself keeps its retry beside it.
	const needsPageReload = isStaleChunk && secondaryAction?.label !== "Reload page"
	const usesPageReload = isRefreshRecovery && (onRetry === undefined || needsPageReload)
	const hasPrimaryAction = canRetry || usesPageReload
	const isAutoRetrying = onRetry !== undefined && canRetry && failure.retryable
	const ownMessage = options.message ?? failureSentence(failure)
	const retryTimingHint = options.message === undefined ? retryAfterHint(failure) : undefined
	const showsRetryButton = hasPrimaryAction && options.hidesRetryButton !== true
	const variant = options.variant ?? "panel"
	const fallbackRecovery =
		!hasPrimaryAction &&
		variant !== "quiet" &&
		secondaryAction === undefined &&
		options.message === undefined &&
		shouldAppendFallbackRecovery(failure)
			? "Reload the page or try again in a moment."
			: undefined
	// An auto-retrying failure always says so, quietly, even beside a Try again button.
	const autoRetryStatus =
		failure.retry_after_seconds !== undefined && failure.retry_after_seconds > 0
			? `Retrying automatically in ${formatRetryAfterSeconds(failure.retry_after_seconds)}…`
			: Option.getOrUndefined(
					Option.map(
						Option.fromUndefinedOr(failure.retry_at),
						(at) => `Retrying automatically after ${at}…`,
					),
				)
	const message = isAutoRetrying
		? autoRetryStatus === undefined
			? autoRetryMessage(ownMessage, options.note)
			: Arr.join(
					[
						Str.replace(RETRY_SOON_ENDING, "")(ownMessage),
						...(options.note === undefined ? [] : [options.note]),
						autoRetryStatus,
					],
					" ",
				)
		: Arr.join(
				[
					canRetry ? Str.replace(RETRY_SOON_ENDING, "")(ownMessage) : ownMessage,
					...(retryTimingHint === undefined ? [] : [retryTimingHint]),
					...(fallbackRecovery === undefined ? [] : [fallbackRecovery]),
					...(options.note === undefined ? [] : [options.note]),
				],
				" ",
			)
	// `className` styles the Try again button itself; `Retry`'s styles the button row.
	const retryButtons = (variant: "ghost" | "outline", className?: string) => {
		if (!showsRetryButton) return []
		if (usesPageReload) {
			return [
				LinkButton(h, { size: "sm", variant, className, href: "" }, ["Reload page"]).attr(
					"rel",
					"external",
				),
			]
		}
		if (onRetry !== undefined && canRetry) {
			return [Button(h, { size: "sm", variant, className }, ["Try again"]).on("click", onRetry)]
		}
		return []
	}
	// Drawn in the row's own variant, so it reads as a peer button beside Try again.
	const secondary = (variant: "ghost" | "outline") =>
		secondaryAction === undefined
			? []
			: [
					Button(h, { size: "sm", variant }, [secondaryAction.label]).on(
						"click",
						secondaryAction.onClick,
					),
				]
	const retry = (variant: "ghost" | "outline", className?: string) => {
		const buttons = [...retryButtons(variant), ...secondary(variant)]
		return buttons.length === 0
			? []
			: [h.div.class(cn("flex flex-wrap items-center gap-2", className)).children(buttons)]
	}
	const category = failureCategory(failure)
	const kind = options.kind ?? failureKind(failure)
	const minDelayMs =
		failure.retry_after_seconds !== undefined && failure.retry_after_seconds > 0
			? Num.multiply(failure.retry_after_seconds, 1000)
			: undefined
	// The root `div` with the probes mounted when the failure retries on its own.
	const root = (attributes: Readonly<Record<string, string | undefined>>) => {
		const element = h.div.attrs({
			...attributes,
			"data-failure-kind": kind,
			"data-failure-category": category,
		})
		return onRetry === undefined || !isAutoRetrying
			? element
			: element.onMount(
					NetworkAutoRetry({
						retryKey: encodeJson(onRetry),
						...Option.match(Option.fromUndefinedOr(minDelayMs), {
							onNone: () => undefined,
							onSome: (value) => ({ minDelayMs: value }),
						}),
						...Option.match(Option.fromUndefinedOr(failure.retry_at), {
							onNone: () => undefined,
							onSome: (retryAt) => ({ retryAt }),
						}),
					}).pipe(Mount.map(() => onRetry)),
				)
	}
	// A failure is an alert (assertive); the quiet variant is the `status` line.
	const alertRegion = { role: "alert", "aria-atomic": "true" }

	if (variant === "quiet") {
		return root({
			class: cn("flex items-center gap-2", options.className),
			role: "status",
			title: message,
		}).children(
			h.p
				.class(
					cn(
						"font-prose text-xs text-muted-foreground",
						options.hasVisibleMessage === true && "truncate",
					),
				)
				.children(
					heading,
					h.span
						.class(options.hasVisibleMessage === true ? "" : "sr-only")
						.children(`. ${message}`),
				),
			retryButtons(
				"ghost",
				"h-6 px-2 font-prose text-xs text-muted-foreground hover:text-foreground active:text-foreground sm:text-xs",
			),
		)
	}

	if (variant === "inline") {
		return root({ class: cn("flex flex-col gap-1.5 py-4", options.className), ...alertRegion }).children(
			h.div
				.class("flex items-center gap-2")
				.children(
					KindChip(h, kind, false),
					h.p.class("font-prose text-xs font-medium text-foreground").children(heading),
				),
			h.p
				.class("font-prose text-xs whitespace-pre-wrap break-words text-muted-foreground")
				.children(message),
			retry("outline", "mt-1 w-fit"),
		)
	}

	if (variant === "row") {
		return root({
			class: cn(
				"flex flex-wrap items-center gap-x-4 gap-y-3 rounded-md border border-dashed px-4 py-4",
				options.className,
			),
			...alertRegion,
		}).children(
			KindChip(h, kind, true),
			h.div
				.class("min-w-0 flex-1 basis-56 space-y-0.5")
				.children(
					h.p.class("font-prose text-sm font-medium text-foreground").children(heading),
					h.p.class("font-prose text-xs wrap-break-word text-muted-foreground").children(message),
				),
			retry("outline", "shrink-0"),
		)
	}

	const actions = retry("outline")
	// The empty state's layout with a warning tile; `py-12` at every width keeps it inside short cards.
	return root({
		class: cn(
			"flex h-full min-w-0 flex-col items-center justify-center gap-6 px-6 py-12 text-center text-balance",
			options.className,
		),
		...alertRegion,
	}).children(
		EmptyMedia(h, { variant: "icon" }).children(
			Icon(h, "CircleWarningIcon", { className: "text-destructive" }),
		),
		EmptyHeader(h).children(
			EmptyTitle(h).children(heading),
			EmptyDescription(h, "font-mono text-xs whitespace-pre-wrap wrap-anywhere").children(message),
		),
		actions.length > 0 && EmptyContent(h).children(actions),
	)
}
