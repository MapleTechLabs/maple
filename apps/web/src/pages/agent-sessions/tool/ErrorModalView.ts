// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatNumber, formatPercent, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import {
	errorTextTokens,
	errorTrendBucket,
	failureStatus,
	unwrapToolErrorText,
	variantDifferences,
	type VariantDifference,
} from "../../../kit/tools/tool-error-display"
import { UNGROUPED_FINGERPRINT } from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Option, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPortal } from "@maple/views/kit/DialogView"
import { AppRoute, hrefOf } from "../../../route"
import { ErrorTextHeading, FailureStatusLine, windowRangeLabel } from "../../../kit/ToolErrorParts"
import { type ErrorDetail, type ModalState as Model } from "./modal-data"
import { ToolMessage as Message } from "./messages"
import { occurrencesOf } from "./modal-data"
import { railView } from "./ErrorModalRail"
import { samplesPane } from "./ErrorModalSamples"
import type { Prepared } from "./ToolErrors"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

export type ModalInputs = Readonly<{
	tool: string
	group: Prepared
	position: Readonly<{ index: number; total: number }>
	/** Every failed call of this tool, for the "N% of failures" fact. */
	toolFailures: number
	toolCalls: number
	range: Readonly<{ startMs: number; endMs: number }>
	session: string | undefined
	variant: string | undefined
	timeZone: string
	nowMs: number
}>

const EMPTY_DETAIL: ErrorDetail = { sessions: [], variants: [], breakdown: [] }

export const detailOf = (model: Model): ErrorDetail =>
	Option.getOrElse(AsyncData.getData(model.detail.data), () => EMPTY_DETAIL)

export const differencesOf = (detail: ErrorDetail): ReadonlyMap<string, VariantDifference> => {
	const found = variantDifferences(Arr.map(detail.variants, (row) => unwrapToolErrorText(row.message).text))
	return new Map(
		Arr.flatMap(detail.variants, (row, index) =>
			Arr.map(
				Option.toArray(Option.fromUndefinedOr(found[index])),
				(difference) => [row.message, difference] as const,
			),
		),
	)
}

const facts = (
	h: H,
	items: ReadonlyArray<View.Content<Message> | string>,
): ReadonlyArray<View.Content<Message>> =>
	Arr.map(items, (item, index) =>
		h.span
			.class("contents")
			.children(
				index > 0 ? [Typography(h, { tone: "faint" }).attr("aria-hidden", "true").children("·")] : [],
				typeof item === "string" ? Typography(h, { tone: "muted" }).children(item) : item,
			),
	)

const mutedHeading = (h: H, text: string) =>
	Heading(h, { level: 2, variant: "code", tone: "muted" }).children(text)

const headingOf = (h: H, group: Prepared, text: string) => {
	if (group.fingerprint === UNGROUPED_FINGERPRINT)
		return VStack(h, { gap: "1" }).children(
			mutedHeading(h, "Failures recorded before error grouping"),
			h.p
				.class("max-w-[90ch] font-mono text-xs leading-4.25 text-muted-foreground")
				.children(
					"These calls failed before Maple kept a failure's text, so they cannot be told apart by what they said. They leave this list as raw retention ages them out.",
				),
		)
	if (text === "") return mutedHeading(h, "No error message recorded")
	return ErrorTextHeading(h, errorTextTokens(text))
}

const headerFacts = (h: H, inputs: ModalInputs): ReadonlyArray<View.Content<Message>> => {
	const { group, timeZone } = inputs
	const share = formatPercent(
		inputs.toolFailures > 0 ? Num.divideUnsafe(group.calls, inputs.toolFailures) : 0,
		{
			floor: 0.01,
		},
	)
	return facts(h, [
		Typography(h, { tone: "foreground" }).children(
			formatNumber(group.calls),
			` failed ${pluralize(group.calls, "call")}`,
		),
		`${share} of failures`,
		`${formatNumber(group.sessions)} ${pluralize(group.sessions, "session")}`,
		Timestamp(h, { value: group.firstSeen, timeZone, nowMs: inputs.nowMs, prefix: "first seen" }),
		Timestamp(h, { value: group.lastSeen, timeZone, nowMs: inputs.nowMs, prefix: "last seen" }),
	])
}

const headerLead = (h: H, inputs: ModalInputs) => {
	const { group, position } = inputs
	return VStack(h, { gap: "2.5", shrink: true, grow: true }).children(
		HStack(h, {
			gap: "2.5",
			align: "center",
			wrap: true,
			className: "font-mono text-2xs leading-3.5 text-foreground-subtle",
		}).children(
			h.span(inputs.tool),
			Typography(h, { tone: "faint" }).children("/"),
			h.span("errors"),
			Typography(h, { tone: "faint" }).children("/"),
			h.span(String(Num.increment(position.index)), " of ", String(position.total)),
			group.errorType === ""
				? []
				: [
						Badge(h, { variant: "meta", size: "xs", className: "ml-1 px-1.5" }).children(
							"error.type ",
							group.errorType,
						),
					],
		),
		headingOf(h, group, unwrapToolErrorText(group.message).text),
		HStack(h, {
			align: "center",
			wrap: true,
			className: "gap-x-3.5 gap-y-1 pt-1 font-mono text-2xs leading-3.5",
		}).children(headerFacts(h, inputs)),
	)
}

/** The group's trend over the window, and whether it has stopped. */
const headerTrend = (h: H, inputs: ModalInputs) => {
	const { group, range, timeZone } = inputs
	const bucket = errorTrendBucket(range.startMs, range.endMs)
	const status = failureStatus({
		lastSeen: group.lastSeen,
		callsSince: group.callsSince,
		failures: group.calls,
		calls: inputs.toolCalls,
		nowMs: inputs.nowMs,
	})
	return VStack(h, { gap: "1.5", className: "w-[340px]" }).children(
		HStack(h, { align: "baseline", justify: "between", className: "font-mono" }).children(
			Eyebrow(h, { variant: "mono", leading: "3.5" }, ["Failed calls / ", bucket.unit]),
			Typography(h, { size: "2xs", tone: "subtle", numeric: true, className: "leading-3.5" }).children(
				"max ",
				formatNumber(Num.ReducerMax.combineAll([0, ...group.spark])),
			),
		),
		MiniBars(h, {
			values: group.spark,
			color: "var(--color-severity-error)",
			floor: 4.5,
			floorColor: "var(--input)",
			minHeight: 6.8,
			gap: group.spark.length > 12 ? 0.3 : 3.5,
			className: "h-11 w-[340px] shrink-0",
		}),
		HStack(h, {
			align: "stretch",
			justify: "between",
			className: "font-mono text-2xs leading-3.5 text-foreground-subtle",
		}).children(
			h.span(windowRangeLabel(range.startMs, range.startMs, timeZone)),
			h.span(windowRangeLabel(range.endMs, range.endMs, timeZone)),
		),
		FailureStatusLine(h, {
			status,
			scope: "group",
			timeZone,
			nowMs: inputs.nowMs,
			calls: inputs.toolCalls,
			failures: group.calls,
			activeBuckets: {
				active: Arr.filter(group.spark, (count) => count > 0).length,
				total: group.spark.length,
				unit: bucket.unit,
			},
			className: "justify-end pt-0.5",
		}),
	)
}

const content = (h: H, model: Model, inputs: ModalInputs) => {
	const detail = detailOf(model)
	const differences = differencesOf(detail)
	const { group, session, variant } = inputs
	const occurrences = occurrencesOf(model)
	const samplesTotal =
		variant !== undefined && session === undefined
			? Arr.findFirst(detail.variants, (row) => row.message === variant).pipe(
					Option.flatMapNullishOr((found) => found.calls),
					Option.getOrElse(() => occurrences.length),
				)
			: session !== undefined && variant === undefined
				? Arr.findFirst(detail.sessions, (row) => row.sessionId === session).pipe(
						Option.flatMapNullishOr((found) => found.hits),
						Option.getOrElse(() => occurrences.length),
					)
				: variant === undefined
					? group.calls
					: occurrences.length
	return VStack(h, { shrink: true, className: "min-h-0 grow" })
		.attr("data-slot", "tool-error-modal")
		.children(
			h.header
				.class(
					"flex shrink-0 items-start gap-8 border-b border-border px-6 py-5 max-lg:flex-col max-lg:gap-4",
				)
				.children(
					headerLead(h, inputs),
					VStack(h, {
						align: "end",
						className: "w-[340px] shrink-0 gap-3.5 max-lg:items-start",
					}).children(headerActions(h, model, inputs), headerTrend(h, inputs)),
				),
			h.div.class("flex min-h-0 grow max-md:flex-col").children(
				railView(h, model, inputs, detail, differences),
				samplesPane(h, model, inputs, {
					total: samplesTotal,
					differences: detail.variants.length > 1 ? differences : undefined,
				}),
			),
		)
}

/** The modal's frame: open while a row is, its content the group (the native `Dialog` draws the rest). */
export const ErrorModalFrame = (h: H, model: Model, inputs: ModalInputs | undefined, onClose: Message) =>
	Dialog(h, {
		key: MODAL_ID,
		props: { id: MODAL_ID, kind: "dialog", open: inputs !== undefined, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				showCloseButton: false,
				hasTitle: false,
				hasDescription: false,
				isBottomStickOnMobile: false,
				className: cn(
					"h-[86vh] w-[94vw] max-w-none gap-0 overflow-clip p-0",
					"max-sm:h-[calc(100dvh-2rem)] max-sm:w-[calc(100vw-2rem)]",
				),
			})?.children(inputs === undefined ? [] : [content(h, model, inputs)]) ?? h.text(""),
	})

/** The dialog's id, as the Foldkit modal named it. */
export const MODAL_ID = "agent-tool-error"

const NAV_BUTTON = typographyClass({ tone: "muted", hoverTone: "foreground" })

const headerActions = (h: H, model: Model, inputs: ModalInputs) => {
	const { position } = inputs
	return HStack(h, { gap: "2" }).children(
		IconButton(
			h,
			{
				label: "Previous error",
				variant: "outline",
				className: NAV_BUTTON,
				isDisabled: position.index === 0,
			},
			[Icon(h, "ChevronUpIcon", {}).attr("aria-hidden", "true")],
		).on("click", Message.ClickedStep({ offset: -1 })),
		IconButton(
			h,
			{
				label: "Next error",
				variant: "outline",
				className: NAV_BUTTON,
				isDisabled: position.index >= Num.decrement(position.total),
			},
			[Icon(h, "ChevronDownIcon", {}).attr("aria-hidden", "true")],
		).on("click", Message.ClickedStep({ offset: 1 })),
		IconButton(
			h,
			{
				label:
					model.linkCopy === "failed"
						? "Copy failed"
						: model.linkCopy === "copied"
							? "Link copied"
							: "Copy link",
				variant: "outline",
				className: NAV_BUTTON,
			},
			[Icon(h, model.linkCopy === "copied" ? "CheckIcon" : "LinkIcon", {}).attr("aria-hidden", "true")],
		).on("click", Message.ClickedCopyLink()),
		LinkButton(
			h,
			{
				variant: "outline",
				size: "sm",
				mono: true,
				textSize: "2xs",
				href: hrefOf(AppRoute.AgentSessions({ search: { tools: [inputs.tool], hasErrors: true } })),
			},
			[
				"Open in Sessions",
				Icon(h, "ExternalLinkIcon", { size: 12, className: "text-muted-foreground" }).attr(
					"aria-hidden",
					"true",
				),
			],
		),
		IconButton(h, { label: "Close" }, [Icon(h, "XmarkIcon", {}).attr("aria-hidden", "true")]).on(
			"click",
			Message.ClickedClose(),
		),
	)
}
