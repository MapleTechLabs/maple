/** `/logs/$logId`: one log on its own page, every panel of the log sheet laid out at once. */
import { Command, Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { decodeLogKey, encodeLogKey, type LogKey } from "@maple/views/lib/log-key"
import { logQueriesLayer } from "@maple/views/logs/queries"
import { LogSheet } from "@maple/views/logs/sheet/LogSheet"
import { LogRecord } from "@maple/views/kit/logs/log-row-view"
import { Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { LOG_PAGE_PATH, logPageHref, logTraceHref } from "./log-links"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "../../kit/DetailHeader"
import { GetLog, LogTag } from "../../queries/logs"
import { copiedToast } from "./toasts"
import { LOG_PAGE_GRID_CLASS } from "@maple/views/logs/classes"

export const LogPageProps = nativePageProps({ logId: Schema.String })
export type LogPageProps = typeof LogPageProps.Type

export const LogPageMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	CopiedInPanels: { label: Schema.UndefinedOr(Schema.String), isOk: Schema.Boolean },
	SelectedLogInPanels: { log: LogRecord },
})
export type LogPageMessage = typeof LogPageMessage.Type

/** Try again: the log reads again. */
export class RetryLog extends Command.Service<RetryLog>()("logs/RetryLog", {
	invalidates: () => [LogTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A decoded key carries empty strings for absent context; the read wants them left out. */
export const logArgsOf = (orgId: string, key: LogKey) => ({
	orgId,
	timestamp: key.timestamp,
	serviceName: key.serviceName,
	...(key.traceId !== "" && { traceId: key.traceId }),
	...(key.spanId !== "" && { spanId: key.spanId }),
	...Option.match(Option.fromUndefinedOr(key.recordIdentity), {
		onNone: () => undefined,
		onSome: (recordIdentity) => ({ recordIdentity }),
	}),
})

type LogResult = AsyncResult.AsyncResult<LogRecord | null, LoadFailure>
type H = Html.H<LogPageMessage>

const BACK = { href: "/logs", label: "Back to Logs" }

const bodyExcerpt = (body: string): string => {
	const trimmed = Str.trim(body)
	return trimmed.length > 48 ? `${Str.slice(0, 48)(trimmed)}…` : trimmed || "Log"
}

export const breadcrumbsOf = (key: LogKey | null, log: LogResult): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Logs", href: "/logs" },
	{
		label:
			key === null
				? "Invalid link"
				: AsyncResult.isSuccess(log)
					? log.value === null
						? "Not found"
						: bodyExcerpt(log.value.body)
					: AsyncResult.isFailure(log)
						? "Error"
						: "Loading…",
	},
]

const Loading = (h: H) => [
	SkeletonBlock(h, { height: "24" }),
	h.div
		.class(LOG_PAGE_GRID_CLASS)
		.children(
			Skeleton(h, { className: "h-64 w-full rounded-md" }),
			Skeleton(h, { className: "h-64 w-full rounded-md" }),
		),
]

/** A link that leads nowhere, drawn like the load failure: a dashed card at the top, same type scale. */
const MissingState = (
	h: H,
	options: Readonly<{ title: string; description: string; detail?: View.Content<LogPageMessage> }>,
) =>
	VStack(h, {
		gap: "4",
		align: "center",
		justify: "center",
		className: "rounded-md border border-dashed px-6 py-8 text-center",
	})
		.attr("role", "status")
		.children(
			h.div
				.attrs({
					"aria-hidden": "true",
					class: "rounded-md border bg-surface-faint p-2.5 text-muted-foreground",
				})
				.children(Icon(h, "CircleWarningIcon", { size: 18 })),
			h.div
				.class("max-w-md space-y-1")
				.children(
					Heading(h, { level: 2, variant: "subsection", prose: true }).children(options.title),
					h.p
						.class("font-prose text-ui text-balance text-muted-foreground")
						.children(options.description),
				),
			options.detail,
			LinkButton(h, { variant: "outline", size: "sm", href: BACK.href }, [BACK.label]),
		)

const NotFound = (h: H, key: LogKey) =>
	MissingState(h, {
		title: "Log not found",
		description: "This log could not be found. It may have aged out of retention.",
		detail: KeyValueList(h, { layout: "grid", className: "text-sm" }).children(
			KeyValue(h, { label: "Service" }, [ServiceLabel(h, { serviceName: key.serviceName })]),
			KeyValue(h, { label: "Timestamp", mono: true }, [key.timestamp]),
		),
	})

const Panels = (h: H, props: LogPageProps, log: LogRecord) =>
	LogSheet(h, {
		key: "log-page",
		props: {
			id: "log-page",
			log,
			open: false,
			isPage: true,
			session: "page",
			scope: props.context.orgId,
			pinnedNamespace: props.context.pinnedNamespace,
			hasInfra: false,
			timeZone: props.context.timeZone,
			canFilter: false,
			logPagePath: LOG_PAGE_PATH,
			traceHref: logTraceHref,
		},
		onEmit: {
			// The page's attributes have no Filter action, and there is no sheet to close.
			RequestedClose: () => undefined,
			ChoseAttributeFilter: () => undefined,
			Copied: ({ label, isOk }) => LogPageMessage.CopiedInPanels({ label, isOk }),
			SelectedLog: ({ log: picked }) => LogPageMessage.SelectedLogInPanels({ log: picked }),
		},
	})

/** The page for its props and the log's read: the component's view. */
export const LogPageBody = (h: H, props: LogPageProps, log: LogResult) => {
	const key = decodeLogKey(props.logId)
	const isMissing = key === null || (AsyncResult.isSuccess(log) && log.value === null)
	const titleContent = AsyncResult.isSuccess(log)
		? log.value === null
			? undefined
			: DetailTitle(h, {
					kind: ["Log", log.value.serviceName],
					title: [Str.trim(Str.split("\n")(Str.trim(log.value.body))[0] ?? "") || "Log"],
				})
		: AsyncResult.isFailure(log)
			? undefined
			: DetailTitleSkeleton(h, false)
	const body =
		key === null
			? [
					MissingState(h, {
						title: "Invalid link",
						description: "This log link could not be read. Check that it was copied in full.",
					}),
				]
			: AsyncResult.matchWithError(log, {
					onInitial: () => Loading(h),
					onError: (failure) => [
						ErrorState(h, {
							failure,
							title: "Couldn't load log",
							onRetry: LogPageMessage.ClickedRetry(),
						}),
					],
					onDefect: (defect) => [
						ErrorState(h, {
							failure: toLoadFailure(defect),
							title: "Couldn't load log",
							onRetry: LogPageMessage.ClickedRetry(),
						}),
					],
					onSuccess: ({ value }) =>
						value === null ? [NotFound(h, key)] : [Panels(h, props, value)],
				})
	return DashboardPage(h, isMissing ? { title: "Logs", gap: "sm" } : { titleContent, gap: "sm" }, body)
}

const LogPageDef = Html.component({
	name: "LogPage",
	props: LogPageProps,
	model: Schema.Struct({}),
	message: LogPageMessage,
	queries: {
		log: {
			query: GetLog,
			args: ({ props }) => {
				const key = decodeLogKey(props.logId)
				return key === null ? undefined : logArgsOf(props.context.orgId, key)
			},
		},
	},
})

export const LogPageNoDeps = LogPageDef.make({
	init: () => ({}),
	update: {
		ClickedRetry: ($) => $.run(RetryLog.make({})),
		CopiedInPanels: ($, { label, isOk }) => $.run(ShowToast.make(copiedToast(label, isOk))),
		// A log picked from the trace or the context opens its own page.
		SelectedLogInPanels: ($, { log }) =>
			$.run(Navigate.make({ url: logPageHref(encodeLogKey(log)), isReplace: false })),
	},
	subscriptions: ($) => [reportBreadcrumbs(breadcrumbsOf(decodeLogKey($.props.logId), $.queries.log))],
	view: (h) => LogPageBody(h, h.props, h.queries.log),
})

export const LogPage = LogPageNoDeps.pipe(
	Component.provide([GetLog.layer, RetryLog.layer, logQueriesLayer, ...appRequestsLayer]),
)
