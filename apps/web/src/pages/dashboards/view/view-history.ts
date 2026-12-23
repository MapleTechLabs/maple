/** Version history: the right panel's list of versions, and the banner over a previewed one. */
import type * as Policy from "@maple/domain/policy"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge, Separator } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Pressable } from "@maple/views/kit/Pressable"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import { actorInitials, KIND_DOT, KIND_LABEL, type VersionRow } from "./lib/history"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"
import { ViewMessage } from "./messages"

type H = Html.H<ViewMessage>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const Dot = (h: H) => h.span.attrs({ "aria-hidden": "true", class: "opacity-50" }).children("·")

const VersionItem = (h: H, version: VersionRow, isPreviewing: boolean, isCurrent: boolean, clock: Clock) =>
	h.li.class("relative").children(
		Pressable(h, {
			selectedLane: isPreviewing,
			className: cn(
				"group relative w-full pl-7 pr-3 py-2.5 text-left",
				"hover:bg-surface-sunken active:bg-surface-sunken",
			),
		})
			.on("click", ViewMessage.ClickedVersion({ versionId: version.id }))
			.children(
				StatusDot(h, {
					tone: "custom",
					size: "lg",
					className: cn(
						"absolute left-[15px] top-[14px] ring-2 ring-background",
						KIND_DOT[version.changeKind],
					),
				}),
				HStack(h, { gap: "2", align: "start" }).children(
					h.div.class("min-w-0 flex-1").children(
						HStack(h, { gap: "1.5" }).children(
							Eyebrow(
								h,
								{
									variant: "label",
									tone: isPreviewing ? "primary" : "interactive",
								},
								[KIND_LABEL[version.changeKind]],
							),
							isCurrent &&
								Badge(h, { variant: "live", size: "xs", caps: true }).children("Current"),
							version.isRestore &&
								Icon(h, "ArrowPathIcon", {
									size: 10,
									className: "text-muted-foreground",
								}).attr("aria-label", "restored"),
						),
						h.div
							.class("mt-0.5 truncate text-sm leading-snug text-foreground")
							.children(version.changeSummary ?? KIND_LABEL[version.changeKind]),
						HStack(h, {
							gap: "1.5",
							align: "center",
							className: "mt-1 font-mono text-3xs text-muted-foreground",
						}).children(
							h.span
								.attrs({
									"aria-hidden": "true",
									class: "grid size-3.5 place-items-center rounded-full bg-muted text-4xs font-semibold uppercase text-muted-foreground",
								})
								.children(Str.slice(0, 1)(actorInitials(version.createdBy))),
							h.span.children("v", String(version.versionNumber)),
							Dot(h),
							RelativeTime(h, { value: version.createdAt, ...clock }),
						),
					),
				),
			),
	)

const Loading = (h: H) =>
	VStack(h, { gap: "4", className: "px-4 py-4" })
		.attrs({ role: "status", "aria-label": "Loading history" })
		.children(
			...Arr.map([0, 1, 2, 3], () =>
				VStack(h, { gap: "1.5" }).children(
					Skeleton(h, { className: "h-3 w-32" }),
					Skeleton(h, { className: "h-2.5 w-48 opacity-60" }),
				),
			),
		)

const NoHistory = (h: H) =>
	Empty(h, "gap-0 px-4 py-12 md:py-12").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { className: "mb-3 size-9 rounded-full bg-muted" }).children(
				Icon(h, "HistoryIcon", { size: 16, className: "text-muted-foreground" }),
			),
			EmptyTitle(h, typographyClass({ size: "xs", weight: "medium" })).children("No history yet"),
			EmptyDescription(h, "text-2xs").children(
				"Each save is captured here so you can revisit or restore.",
			),
		),
	)

const List = (h: H, versions: ReadonlyArray<VersionRow>, previewedId: string | null, clock: Clock) => {
	const latest = versions[0]?.id ?? null
	return versions.length === 0
		? NoHistory(h)
		: h.ol
				.class("relative")
				.children(
					Separator(h, "vertical", "absolute left-4 top-3 bottom-3"),
					...Arr.map(versions, (version) =>
						VersionItem(
							h,
							version,
							previewedId === version.id,
							previewedId === null && version.id === latest,
							clock,
						),
					),
				)
}

/** What the version list read came to. */
export type VersionsState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Ready"; versions: ReadonlyArray<VersionRow>; hasMore: boolean }>

export const HistoryPanel = (
	h: H,
	versions: VersionsState,
	previewedId: string | null,
	clock: Clock,
	/** A sheet brings its own close button. */
	isSheet: boolean,
) =>
	VStack(h, { className: "h-full" }).children(
		HStack(h, { gap: "2", align: "center", className: stripClass("header") }).children(
			Icon(h, "HistoryIcon", { className: "size-4" }),
			SectionHeading(h, {
				title: "History",
				count:
					versions._tag === "Ready"
						? `${versions.versions.length}${versions.hasMore ? "+" : ""}`
						: undefined,
			}),
			!isSheet &&
				IconButton(
					h,
					{
						label: "Close history panel",
						size: "icon-xs",
						variant: "ghost-muted",
						className: "ml-auto",
					},
					[Icon(h, "XmarkIcon")],
				).on("click", ViewMessage.ClickedCloseHistory()),
		),
		ScrollRegion(h).children(
			versions._tag === "Loading"
				? Loading(h)
				: versions._tag === "Failed"
					? ErrorState(h, {
							failure: versions.failure,
							variant: "inline",
							title: "Couldn't load history",
							onRetry: ViewMessage.ClickedRetryVersions(),
							className: "px-4",
						})
					: List(h, versions.versions, previewedId, clock),
		),
	)

const RESTORE_BLOCKED_ID = "dashboard-restore-blocked"

/** Restore is a write, so it is off when writes are. */
export const PreviewBanner = (
	h: H,
	options: Readonly<{
		version: VersionRow
		clock: Clock
		grants: ReadonlyArray<Policy.Permission>
		isRestoreBlocked: boolean
		isRestoreOpen: boolean
		isRestoring: boolean
	}>,
) => {
	const { version, isRestoreBlocked } = options
	return [
		HStack(h, {
			gap: "3",
			align: "center",
			className: "mb-4 rounded-md border border-primary-a3 bg-primary-a1 px-3 py-2",
		}).children(
			Icon(h, "HistoryIcon", { className: "size-4 shrink-0 text-primary" }),
			HStack(h, {
				gap: "1.5",
				align: "center",
				shrink: true,
				grow: true,
				className: "font-mono text-2xs text-foreground-soft",
			}).children(
				Typography(h, { tone: "primary", weight: "semibold" }).children("PREVIEW"),
				Dot(h),
				h.span.children("v", String(version.versionNumber)),
				Dot(h),
				RelativeTime(h, { value: version.createdAt, ...options.clock, className: "truncate" }),
			),
			HStack(h, { gap: "1.5" }).children(
				isRestoreBlocked &&
					Typography(h, { size: "2xs", tone: "muted" })
						.attr("id", RESTORE_BLOCKED_ID)
						.children("Restore is off while editing is unavailable"),
				Button(h, { variant: "ghost", size: "sm" }, ["Cancel"]).on(
					"click",
					ViewMessage.ClickedCancelPreview(),
				),
				GatedControl(h, { grants: options.grants }, "dashboards:edit", (isLocked) =>
					Button(h, { variant: "default", size: "sm", isDisabled: isRestoreBlocked || isLocked }, [
						Icon(h, "ArrowPathIcon").attr("data-icon", "inline-start"),
						"Restore this version",
					])
						.attr("aria-describedby", isRestoreBlocked ? RESTORE_BLOCKED_ID : undefined)
						.on("click", ViewMessage.ClickedRestoreVersion()),
				),
			),
		),
		ConfirmDialog(h, {
			id: "dashboard-restore-version",
			open: options.isRestoreOpen,
			onClose: ViewMessage.ClosedRestoreDialog(),
			tone: "default",
			hasIcon: false,
			title: `Restore version v${version.versionNumber}?`,
			description:
				"The current dashboard will be replaced with this version. The current state will be saved as a new history entry, so this is undoable.",
			confirmLabel: "Restore",
			isPending: options.isRestoring,
			onConfirm: ViewMessage.ConfirmedRestore(),
		}),
	]
}
