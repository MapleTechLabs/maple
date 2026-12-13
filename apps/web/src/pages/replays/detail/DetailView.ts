// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The replay detail page's view: the studio (identity, player, timeline, rail) or its entry states. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { shortId } from "@maple/ui/lib/ids"
import { initialsFrom } from "@maple/ui/lib/initials"
import { hostFromUrl } from "@maple/ui/lib/replay"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { Badge } from "@maple/views/kit/Display"
import { ErrorCountPill } from "@maple/views/kit/ErrorCountPill"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { warmAvatarTone } from "@maple/views/kit/avatar-tone"
import { inlineCodeClassName } from "@maple/views/kit/inline-code.helpers"
import * as AsyncData from "@maple/views/data/async-data"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { DashboardPage } from "../../../kit/DashboardPage"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { LivePill } from "../../../kit/SessionMarks"
import { parseChTimestampMs } from "../recording/replay-timeline"
import { detailOf, durationOf, isActive, labelOf, playerStatus } from "./derive"
import { ReplayDetailMessage as Message } from "./messages"
import type { Model, ReplayDetail } from "./model"
import { WatchReplayPlayer } from "./mounts"
import { replaySurface, replayTransport } from "./view-player"
import { sessionRail } from "./view-rail"
import { copy } from "./view-session"
import { replayTimeline } from "./view-timeline"

type H = Html.H<Message>

/** The crumb: the short id once loaded, else the state it is in. */
export const replayBreadcrumbs = (model: Model): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Replays", href: "/replays" },
	{
		label: AsyncData.matchData(model.detail.data, {
			onEmpty: () => "Loading…",
			onFailure: () => "Error",
			onData: (session) =>
				session === null ? "Not found" : shortId(model.sessionId, "session", { length: 8 }),
		}),
	},
]

/** The one-shot entrance (frozen at its end state when motion is reduced). */
const reveal = (h: H, delay: number, child: View.Content<Message>) =>
	h.div
		.class(
			"animate-in fade-in slide-in-from-bottom-2 [animation-duration:300ms] [animation-timing-function:ease-out] motion-reduce:animate-none",
		)
		.attr("style", styleText({ animationDelay: `${delay}s`, animationFillMode: "backwards" }))
		.children(child)

const identityBar = (h: H, model: Model, session: ReplayDetail, timeZone: string) => {
	const label = labelOf(session)
	const startedEpoch = parseChTimestampMs(session.startTime)
	return HStack(h, { wrap: true, className: "gap-x-4 gap-y-2" }).children(
		HStack(h, { gap: "2.5", align: "center", shrink: true, grow: true }).children(
			h.div
				.class(
					`grid size-8 shrink-0 place-items-center rounded-full ${warmAvatarTone(model.sessionId)} text-xs font-semibold`,
				)
				.children(initialsFrom(label)),
			// The studio fills the canvas, so its identity bar is the page header and this its h1.
			Heading(h, { level: 1, variant: "subsection", className: "min-w-0 truncate", leading: "tight" })
				.attr("title", label)
				.children(label),
			isActive(model, session)
				? LivePill(h, false)
				: Badge(h, { variant: "muted", pill: true, className: "gap-1.5" }).children(
						StatusDot(h),
						"Ended",
					),
			TextLink(h, {
				href: session.urlInitial,
				tone: "muted",
				isMono: true,
				size: "xs",
				className: "hidden min-w-0 max-w-64 gap-1.5 sm:inline-flex",
			})
				.attrs({ target: "_blank", rel: "noreferrer" })
				.children(
					Icon(h, "GlobeIcon", { className: "size-3 shrink-0" }),
					Typography(h, { truncate: true }).children(hostFromUrl(session.urlInitial)),
				),
			Number.isFinite(startedEpoch) &&
				h.span
					.class(
						"hidden shrink-0 items-center gap-1.5 text-xs text-muted-foreground md:inline-flex",
					)
					.children(
						Icon(h, "ClockIcon", { className: "size-3 shrink-0" }),
						RelativeTime(h, {
							value: startedEpoch,
							nowMs: model.nowMs,
							timeZone,
							prefix: "started",
						}),
					),
			// The id chip holds its copy button, so it borrows the chip's look on a span.
			h.span
				.class(
					inlineCodeClassName(
						"chip",
						"hidden shrink-0 items-center gap-1 text-2xs text-muted-foreground xl:inline-flex",
					),
				)
				.children(
					shortId(model.sessionId, "session", { length: 8 }),
					copy(h, "identity", model.sessionId, "Session ID", "size-5"),
				),
		),
		HStack(h, { gap: "3", align: "center", className: "shrink-0" }).children(
			HStack(h, { gap: "1.5", align: "baseline", as: "span" }).children(
				Typography(h, { size: "sm", weight: "semibold", numeric: true }).children(
					formatSessionDuration(durationOf(session)),
				),
				Eyebrow(h, {}, ["Duration"]),
			),
			session.errorCount > 0 && ErrorCountPill(h, { count: session.errorCount }),
		),
	)
}

/** The stage column (identity, player, timeline) and the rail. */
const studio = (h: H, model: Model, session: ReplayDetail, timeZone: string) => {
	const { status, failure } = playerStatus(model, session)
	const transport = replayTransport(h, model, status)
	return h.div
		.class("flex min-h-0 flex-1 flex-col lg:flex-row")
		.attrs({
			"data-replay-ready":
				status === "ready" && model.player.playback._tag !== "Buffering" && model.player.totalMs > 0
					? ""
					: undefined,
		})
		.onMount(WatchReplayPlayer())
		.children(
			VStack(h, { shrink: true, grow: true, className: "gap-3.5 overflow-y-auto p-4" }).children(
				reveal(h, 0, identityBar(h, model, session, timeZone)),
				VStack(h).children(
					replaySurface(h, model, session, {
						status,
						failure,
						sessionActive: isActive(model, session),
					}),
					transport,
				),
				reveal(h, 0.08, replayTimeline(h, model, session.traceIds)),
			),
			sessionRail(h, model, session),
		)
}

const detailSkeleton = (h: H) =>
	h.div
		.class("flex flex-col gap-3.5 lg:flex-row")
		.children(
			VStack(h, { shrink: true, grow: true, className: "gap-3.5" }).children(
				HStack(h, { gap: "3" }).children(
					Skeleton(h, { className: "size-8 shrink-0 rounded-full" }),
					Skeleton(h, { className: "h-4 w-44" }),
					Skeleton(h, { className: "h-4 w-64" }),
					Skeleton(h, { className: "ml-auto h-4 w-24" }),
				),
				Skeleton(h, { className: "aspect-video w-full rounded-t-md" }),
				Skeleton(h, { className: "-mt-3.5 h-14 w-full rounded-b-md" }),
				SkeletonBlock(h, { height: "48" }),
			),
			Skeleton(h, { className: "h-72 w-full rounded-md lg:h-auto lg:w-84 lg:shrink-0" }),
		)

const notFound = (h: H, sessionId: string) =>
	ResourceNotFound(h, {
		title: "Session not found",
		description: [
			"No metadata for session ",
			InlineCode(h).children(sessionId),
			". It may have expired or not been ingested yet.",
		],
		back: { href: "/replays", label: "Back to replays" },
	})

/** The page for its Model; the probe and the component share it. */
export const ReplayDetailView = (h: H, model: Model, timeZone: string) =>
	DashboardPage(h, { fill: detailOf(model) !== undefined }, [
		AsyncData.matchData(model.detail.data, {
			onEmpty: () => detailSkeleton(h),
			onFailure: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load session replay",
					onRetry: Message.ClickedRetryDetail(),
				}),
			onData: (row) => (row === null ? notFound(h, model.sessionId) : studio(h, model, row, timeZone)),
		}),
	])
