import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client"
import { EMPTY_VALUE, pluralize } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { nonZeroOr } from "@maple/ui/lib/number"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { parseAttributes } from "@maple/ui/lib/span-tree"
import { cn } from "@maple/ui/lib/utils"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { DetailRailField, DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { TextLink } from "@maple/views/kit/TextLink"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Record as Rec } from "effect"
import { countryFlag, countryName } from "../../analytics/model/labels"
import { AppRoute, hrefOf } from "../../../route"
import { browserIconFor, deviceIconFor } from "../../../kit/SessionMarks"
import { recordedMarker, visitorHistory } from "../recording/replay-window"
import { durationOf } from "./derive"
import type { ReplayDetailMessage as Message } from "./messages"
import type { ReplayDetail } from "./model"

// The rail's Session tab.

type H = Html.H<Message>

/** What the Session tab reads off the Model. */
export type SessionView = Readonly<{ sessionId: string }>

const row = (
	h: H,
	options: Readonly<{ icon: IconName; label: string; hint?: string | undefined; title?: string }>,
	children: ReadonlyArray<View.Content<Message> | string>,
) => DetailRailRow(h, { ...options, labelWidth: "102px" }).children(children)

const value = (h: H, text: string, options: Readonly<{ isMono?: boolean; className?: string }> = {}) =>
	h.span
		.class(
			cn(
				typographyClass({ size: "xs", tone: "foreground" }),
				options.isMono === true && typographyClass({ mono: true }),
				options.className,
			),
		)
		.children(text)

/** A copy button owning its status; `key` names it among the page's copy buttons. */
export const copy = (h: H, key: string, text: string, label: string, className = "ml-1 size-5 shrink-0") =>
	CopyButton(h, { key, props: { value: text, label, iconSize: 12, className } })

const link = (h: H, href: string, text: string, isMono: boolean, tooltip: string) =>
	TextLink(h, { href, isMono, size: "xs", weight: "normal", className: "block truncate" })
		.attrs(tooltipTrigger(tooltip))
		.children(text)

const stat = (h: H, iconName: IconName, label: string, count: number, isDanger = false) =>
	VStack(h, {
		gap: "0.5",
		className: cn(
			"rounded-md border border-border-subtle bg-surface-sunken px-2 py-1.5",
			isDanger && "border-severity-error-a3 bg-severity-error-a1",
		),
	}).children(
		HStack(h, {
			gap: "1",
			align: "center",
			as: "span",
			className: typographyClass({ size: "3xs", tone: "muted" }),
		}).children(
			Icon(h, iconName, {
				className: cn("size-3 shrink-0", isDanger && "text-severity-error"),
			}).attr("aria-hidden", "true"),
			Typography(h, { truncate: true }).children(label),
		),
		h.span
			.class(
				cn(
					typographyClass({ size: "sm", weight: "semibold", numeric: true }),
					isDanger ? "text-severity-error" : "text-foreground",
				),
			)
			.children(String(count)),
	)

const legend = (h: H, swatch: string, label: string, text: string) =>
	HStack(h, { gap: "1.5", as: "span" }).children(
		StatusDot(h, { tone: "custom", className: swatch }),
		label,
		Typography(h, { tone: "foreground", numeric: true }).children(text),
	)

const summary = (h: H, session: ReplayDetail) => {
	const total = durationOf(session)
	const active = session.activeTimeMs
	const idle = session.idleTimeMs
	const share =
		total !== null && total > 0 && (active !== null || idle !== null)
			? {
					active: Num.ReducerMin.combine(
						100,
						Num.multiply(Num.divideUnsafe(active ?? 0, total), 100),
					),
					idle: Num.ReducerMin.combine(100, Num.multiply(Num.divideUnsafe(idle ?? 0, total), 100)),
				}
			: null
	const isErrored = session.errorCount > 0
	return h.section.class("border-b border-border-subtle px-4 py-3.5").children(
		StatFigure(h, { value: formatSessionDuration(total), unit: "on the page" }),
		share === null
			? []
			: [
					SegmentedBar(h, {
						segments: [
							{ key: "active", value: share.active, className: "bg-primary" },
							{ key: "idle", value: share.idle, className: "bg-foreground-faint" },
						],
						total: 100,
						className: "mt-3 h-1 gap-px bg-muted",
					}),
					HStack(h, {
						gap: "4",
						align: "center",
						className: "mt-2 text-2xs text-muted-foreground",
					}).children(
						active === null
							? []
							: [legend(h, "bg-primary", "Active", formatSessionDuration(active))],
						idle === null
							? []
							: [legend(h, "bg-foreground-faint", "Idle", formatSessionDuration(idle))],
					),
				],
		h.div
			.class("mt-3 grid grid-cols-3 gap-1.5")
			.children(
				stat(h, "FileIcon", "Pages", nonZeroOr(session.pageViews, 1)),
				stat(h, "CursorPointerIcon", "Clicks", session.clickCount),
				stat(
					h,
					"AlertWarningIcon",
					pluralize(session.errorCount, "Error"),
					session.errorCount,
					isErrored,
				),
			),
	)
}

const DAY_MS = 86_400_000

/** Replays are kept for 30 days: these links list every session, whatever range the list last had. */
const ALL_SESSIONS_PRESET = "1mo"

/** The user page over a day either side of this session, so the session is in its window. */
export const sessionUserHref = (
	userId: string,
	session: Pick<ReplayDetail, "startTime" | "lastActivityAt">,
): string => {
	const startMs = parseWarehouseDateTime(session.startTime)
	const endMs = session.lastActivityAt === null ? startMs : parseWarehouseDateTime(session.lastActivityAt)
	return hrefOf(
		AppRoute.UserDetail({
			userId,
			search: {
				startTime: formatWarehouseDateTime(Num.subtract(startMs, DAY_MS)),
				endTime: formatWarehouseDateTime(Num.sum(endMs, DAY_MS)),
			},
		}),
	)
}

const identity = (h: H, session: ReplayDetail) => {
	const traits = Rec.toEntries(parseAttributes(session.userTraits))
	const userId = session.userId ?? ""
	const { userName, userEmail, groupName, groupId } = session
	if (!userName && !userEmail && !userId && !groupName && !groupId && traits.length === 0) return null
	return DetailRailGroup(h, "Identity").children(
		userName
			? [
					row(h, { icon: "UserIcon", label: "Name", title: userName }, [
						value(h, userName, { className: "truncate" }),
					]),
				]
			: [],
		userEmail
			? [
					row(h, { icon: "EnvelopeIcon", label: "Email", title: userEmail }, [
						value(h, userEmail, { isMono: true, className: "truncate" }),
						copy(h, "email", userEmail, "Email"),
					]),
				]
			: [],
		userId
			? [
					row(h, { icon: "IdBadgeIcon", label: "User ID", title: userId }, [
						link(
							h,
							hrefOf(AppRoute.Replays({ search: { userId, timePreset: ALL_SESSIONS_PRESET } })),
							userId,
							true,
							"All sessions from this user",
						),
						copy(h, "userId", userId, "User ID"),
					]),
					row(h, { icon: "UsersIcon", label: "User", title: userId }, [
						link(
							h,
							sessionUserHref(userId, session),
							"Open user page",
							false,
							"Everything Maple holds for this user: sessions, events and MCP sessions",
						),
					]),
				]
			: [],
		groupName || groupId
			? [
					row(
						h,
						{
							icon: "TagIcon",
							label: "Group",
							hint: groupName && groupId ? groupId : undefined,
							title: Arr.join(Arr.filter([groupName, groupId], Boolean), " · "),
						},
						[
							groupName
								? link(
										h,
										hrefOf(
											AppRoute.Replays({
												search: { group: groupName, timePreset: ALL_SESSIONS_PRESET },
											}),
										),
										groupName,
										false,
										"All sessions from this group",
									)
								: link(
										h,
										hrefOf(
											AppRoute.Replays({
												search: { groupId, timePreset: ALL_SESSIONS_PRESET },
											}),
										),
										groupId,
										true,
										"All sessions from this group",
									),
						],
					),
				]
			: [],
		traits.length > 0
			? [
					DetailRailField(h, { label: "Traits" }).children(
						HStack(h, {
							align: "stretch",
							wrap: true,
							className: "gap-x-2 gap-y-0.5 text-2xs text-muted-foreground",
						}).children(
							Arr.map(traits, ([key, text]) =>
								TruncatedText(h, { text: `${key}: ${text}`, className: "max-w-full" }, [
									key,
									"=",
									Typography(h, { tone: "soft" }).children(text),
								]),
							),
						),
					),
				]
			: [],
	)
}

const envFact = (
	h: H,
	options: Readonly<{
		icon: IconName
		glyph?: string | undefined
		label: string
		value: string
		className?: string
	}>,
) =>
	HStack(h, { gap: "2", shrink: true, as: "span" })
		.attr("title", `${options.label}: ${options.value || "unknown"}`)
		.children(
			options.glyph === undefined || options.glyph === ""
				? Icon(h, options.icon, {
						className: typographyClass({ tone: "muted", className: "size-3.5 shrink-0" }),
					}).attr("aria-hidden", "true")
				: h.span
						.class("w-3.5 shrink-0 text-center text-sm leading-none")
						.attr("aria-hidden", "true")
						.children(options.glyph),
			h.span
				.class(
					cn(
						typographyClass({ size: "xs", truncate: true, className: "min-w-0" }),
						options.value ? "text-foreground" : "text-muted-foreground",
						options.className,
					),
				)
				.children(options.value || EMPTY_VALUE),
		)

const path = (h: H, text: string) =>
	Typography(h, {
		size: "xs",
		tone: "foreground",
		mono: true,
		truncate: true,
		className: "min-w-0",
	}).children(text)

const acquisition = (h: H, session: ReplayDetail) =>
	session.entryPath || session.referrerHost || session.utmSource
		? DetailRailGroup(h, "Acquisition").children(
				session.entryPath
					? [
							row(
								h,
								{ icon: "ArrowRightFromLineIcon", label: "Entry", title: session.entryPath },
								[path(h, session.entryPath)],
							),
						]
					: [],
				session.exitPath
					? [
							row(h, { icon: "LogoutIcon", label: "Exit", title: session.exitPath }, [
								path(h, session.exitPath),
							]),
						]
					: [],
				row(h, { icon: "LinkIcon", label: "Referrer" }, [
					session.referrerHost
						? value(h, session.referrerHost, { isMono: true, className: "truncate" })
						: value(h, "None", { className: "text-muted-foreground" }),
				]),
				session.utmSource
					? [
							row(h, { icon: "PaperPlaneIcon", label: "Source" }, [
								value(
									h,
									Arr.join(
										Arr.filter([session.utmSource, session.utmMedium], Boolean),
										" / ",
									),
									{
										className: "truncate",
									},
								),
							]),
						]
					: [],
				session.utmCampaign
					? [
							row(h, { icon: "RocketIcon", label: "Campaign", title: session.utmCampaign }, [
								value(h, session.utmCampaign, { className: "truncate" }),
							]),
						]
					: [],
			)
		: null

const context = (h: H, model: SessionView, session: ReplayDetail) => {
	const recorded = recordedMarker(session.resourceAttributes)
	return DetailRailGroup(h, "Context").children(
		session.serviceName
			? [
					row(h, { icon: "ServerIcon", label: "Service", title: session.serviceName }, [
						value(h, session.serviceName, { isMono: true, className: "truncate" }),
						copy(h, "service", session.serviceName, "Service name"),
					]),
				]
			: [],
		row(h, { icon: "IdBadgeIcon", label: "Session ID", title: model.sessionId }, [
			value(h, shortId(model.sessionId, "session", { ellipsis: true }), {
				isMono: true,
				className: "truncate",
			}),
			copy(h, "session", model.sessionId, "Session ID"),
		]),
		recorded === undefined
			? []
			: [
					row(h, { icon: "EyeIcon", label: "Recording" }, [
						HStack(h, { gap: "1.5", align: "center", as: "span", className: "text-xs" }).children(
							StatusDot(h, { tone: recorded ? "ok" : "neutral" }),
							Typography(h, { tone: recorded ? "foreground" : "muted" }).children(
								recorded ? "Recorded" : "Not recorded",
							),
						),
					]),
				],
		session.userAgent
			? [
					DetailRailField(h, { label: "User agent" }).children(
						Typography(h, {
							size: "3xs",
							tone: "muted",
							mono: true,
							className: "break-words leading-3.75",
						}).children(session.userAgent),
					),
				]
			: [],
	)
}

/** The Session tab: the recording's numbers, then identity, visitor, acquisition, environment and context. */
export const sessionTab = (h: H, model: SessionView, session: ReplayDetail) =>
	ScrollRegion(h).children([
		summary(h, session),
		identity(h, session),
		session.visitorId
			? DetailRailGroup(h, "Visitor").children(
					row(h, { icon: "FingerprintIcon", label: "Visitor ID", title: session.visitorId }, [
						link(
							h,
							hrefOf(
								AppRoute.Replays({
									search: { visitorId: session.visitorId, timePreset: ALL_SESSIONS_PRESET },
								}),
							),
							shortId(session.visitorId, "generic", { ellipsis: true }),
							true,
							"All sessions from this visitor",
						),
					]),
					row(h, { icon: "UserIcon", label: "Visitor" }, [
						value(h, visitorHistory(session.resourceAttributes, session.visitorIsNew)),
					]),
				)
			: null,
		acquisition(h, session),
		DetailRailGroup(h, "Environment").children(
			h.div.class("grid grid-cols-2 gap-x-3 gap-y-2 pt-0.5").children(
				envFact(h, {
					icon: browserIconFor(session.browserName),
					label: "Browser",
					value: session.browserName,
				}),
				envFact(h, {
					icon: "CubeIcon",
					label: "Operating system",
					value: session.osName,
				}),
				envFact(h, {
					icon: deviceIconFor(session.deviceType),
					label: "Device",
					value: session.deviceType,
					className: "capitalize",
				}),
				envFact(h, {
					icon: "GlobeIcon",
					glyph: session.country ? countryFlag(session.country) : undefined,
					label: "Country",
					value: session.country ? countryName(session.country) : "",
				}),
			),
		),
		context(h, model, session),
	])
