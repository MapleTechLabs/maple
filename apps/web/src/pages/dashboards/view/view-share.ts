/** The share dialog: who can open the board, its link and expiry, and what viewers cannot see. */
import type { DashboardDocument } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { Radio, RadioGroup, type RadioGroupConfig } from "@maple/views/kit/RadioGroup"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, DateTime, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SHAREABLE_WIDGET_KINDS, unsupportedShareWidgets } from "../kit/share-support"
import { type Access, EXPIRY_PRESETS, type ShareLinkRange, type ShareRow, shareUrl } from "./lib/share"
import { ViewMessage } from "./messages"

type H = Html.H<ViewMessage>

export const SHARE_DIALOG_ID = "dashboard-share-dialog"

const ACCESS: ReadonlyArray<Readonly<{ value: Access; icon: IconName; title: string; body: string }>> = [
	{
		value: "off",
		icon: "LockIcon",
		title: "Not shared",
		body: "Only members of this organization with access to Maple can see it.",
	},
	{
		value: "org",
		icon: "ShieldIcon",
		title: "Anyone in this organization",
		body: "Signed-in members of this organization can open the link.",
	},
	{
		value: "public",
		icon: "GlobeIcon",
		title: "Anyone with the link",
		body: "No sign-in required. Anyone who has the link can view this dashboard and its data.",
	},
]

/** A muted (or error) line with the warning glyph. */
export const NoticeRow = (h: H, tone: "muted" | "error", children: ReadonlyArray<string>) =>
	HStack(h, {
		align: "start",
		gap: "2",
		className: cn("text-xs leading-relaxed", tone === "error" ? TONE_TEXT.crit : "text-muted-foreground"),
	}).children(
		Icon(h, "CircleWarningIcon", { size: 14, className: "mt-0.5 shrink-0" }),
		h.p.class("min-w-0").children(...children),
	)

/** The copyable link, and Replace behind a confirmation. */
export const ShareLinkRow = (
	h: H,
	options: Readonly<{ url: string; replaceWarning: string; isReplaceOpen: boolean }>,
) => [
	HStack(h, { gap: "2" }).children(
		h.div
			.class("min-w-0 flex-1")
			.children(
				CopyableField(h, { id: "dashboard-share-link", value: options.url, copyLabel: "Share link" }),
			),
		Button(h, { size: "sm", variant: "outline" }, [Icon(h, "ArrowRotateClockwiseIcon"), "Replace"]).on(
			"click",
			ViewMessage.ClickedReplaceShare(),
		),
	),
	ConfirmDialog(h, {
		id: "dashboard-share-replace",
		open: options.isReplaceOpen,
		onClose: ViewMessage.ClosedReplaceShare(),
		title: "Replace this link?",
		description: `${options.replaceWarning} This cannot be undone.`,
		confirmLabel: "Replace link",
		isNested: true,
		onConfirm: ViewMessage.ConfirmedReplaceShare(),
	}),
]

/** When the board link stops working: a preset picker over the stored expiry. */
const ExpiryRow = (h: H, board: ShareRow, options: ShareDialogOptions) => {
	const expiresAt = board.expiresAt
	const when =
		expiresAt === undefined
			? null
			: formatTimestampInTimezone(expiresAt, {
					timeZone: options.link.timeZone,
					style: "range",
					withYear: true,
				})
	const expiresMs = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(expiresAt), (expiresAt) =>
			Option.getOrUndefined(DateTime.make(expiresAt)),
		),
	)
	const expired =
		expiresMs !== undefined &&
		options.nowMs !== null &&
		DateTime.toEpochMillis(expiresMs) <= options.nowMs
	return HStack(h, { gap: "3", justify: "between" }).children(
		VStack(h, { gap: "0.5", className: "min-w-0" }).children(
			Typography(h, { size: "sm", weight: "medium", as: "div" }).children("Link expires"),
			Typography(h, { size: "xs", tone: expired ? "error" : "muted", as: "p" }).children(
				when === null
					? "The link works until you stop sharing."
					: expired
						? `Expired ${when}. Pick a new expiry to bring it back.`
						: `Stops working ${when}.`,
			),
		),
		SelectControl(h, {
			id: "dashboard-share-expiry",
			size: "sm",
			className: "w-36 shrink-0",
			value: expiresAt === undefined ? "never" : "current",
			isDisabled: options.isBusy,
			ariaLabel: "Link expires",
			entries: [
				...(when === null ? [] : [selectOption("current", expired ? "Expired" : "Scheduled")]),
				...Arr.map(EXPIRY_PRESETS, (preset) => selectOption(preset.value, preset.label)),
			],
			onChange: (value) => ViewMessage.PickedShareExpiry({ value }),
		}),
	)
}

const AccessOption = (h: H, config: RadioGroupConfig<ViewMessage>, option: (typeof ACCESS)[number]) =>
	Label(h, {
		className:
			"group flex cursor-pointer items-start gap-3 px-3.5 py-3 font-normal hover:bg-surface-sunken active:bg-surface-sunken has-[[data-checked]]:bg-surface-strong",
	})
		.attrs({ for: `share-${option.value}`, id: `share-${option.value}-label` })
		.children(
			Icon(h, option.icon, {
				size: 16,
				className: "mt-0.5 shrink-0 text-muted-foreground group-has-[[data-checked]]:text-primary",
			}),
			Spaced(h, { space: "0.5", fill: true }).children(
				Typography(h, { size: "sm", weight: "medium", as: "div", className: "leading-5" }).children(
					option.title,
				),
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
					option.body,
				),
			),
			...Radio(h, config, option.value, "mt-0.5 shrink-0"),
		)

export type ShareDialogOptions = Readonly<{
	open: boolean
	isReplaceOpen: boolean
	document: DashboardDocument
	shares: AsyncResult.AsyncResult<ReadonlyArray<ShareRow>, LoadFailure>
	origin: string
	pendingAccess: Access | null
	isBusy: boolean
	error: string | null
	link: ShareLinkRange
	nowMs: number | null
}>

/** Who can open the board is stated only once the list is read: a public board must not look private. */
const PanelContent = (h: H, options: ShareDialogOptions) => {
	const failed = (failure: LoadFailure) => [
		ErrorState(h, {
			failure,
			title: "Couldn't load sharing settings",
			variant: "inline",
			onRetry: ViewMessage.ClickedRetryShares(),
		}),
	]
	return AsyncResult.matchWithError(options.shares, {
		onInitial: () => [Skeleton(h, { className: "h-48 w-full" })],
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onError: failed,
		onSuccess: ({ value }) => ShareSettings(h, options, value),
	})
}

const ShareSettings = (h: H, options: ShareDialogOptions, shares: ReadonlyArray<ShareRow>) => {
	const boardShare = Option.getOrUndefined(Arr.findFirst(shares, (share) => share.widgetId === null))
	const access: Access = options.pendingAccess ?? boardShare?.mode ?? "off"
	const config: RadioGroupConfig<ViewMessage> = {
		value: Option.some(access),
		items: Arr.map(ACCESS, (option) => ({
			value: option.value,
			id: `share-${option.value}-radio`,
			inputId: `share-${option.value}`,
		})),
		onSelect: (value) => ViewMessage.PickedShareAccess({ value }),
		onMove: (item) => ViewMessage.PickedShareAccess({ value: item.value }),
	}
	const unsupported = unsupportedShareWidgets(options.document.widgets)
	return [
		RadioGroup(h, {
			className: "gap-0 divide-y divide-border-subtle overflow-hidden rounded-md border",
		}).children(...Arr.map(ACCESS, (option) => AccessOption(h, config, option))),
		...(boardShare === undefined
			? []
			: [
					...ShareLinkRow(h, {
						url: shareUrl(options.origin, boardShare.token, options.link),
						replaceWarning:
							"Anyone using the current link loses access to this dashboard. Chart embeds keep working.",
						isReplaceOpen: options.isReplaceOpen,
					}),
					ExpiryRow(h, boardShare, options),
				]),
		unsupported.length > 0 &&
			boardShare !== undefined &&
			NoticeRow(h, "muted", [
				unsupported.length === 1
					? "1 widget won't render for viewers"
					: `${unsupported.length} widgets won't render for viewers`,
				": ",
				Arr.join(
					Arr.map(unsupported, (widget) => widget.title),
					", ",
				),
				". Shared views support",
				" ",
				SHAREABLE_WIDGET_KINDS,
				".",
			]),
		options.error !== null && NoticeRow(h, "error", [options.error]),
	]
}

export const ShareDialog = (h: H, options: ShareDialogOptions) =>
	Dialog(h, {
		key: SHARE_DIALOG_ID,
		props: { id: SHARE_DIALOG_ID, kind: "dialog", open: options.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? ViewMessage.ClosedShareDialog() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				hasDescription: true,
				className: "sm:max-w-lg",
				nestedDialogs: options.isReplaceOpen ? 1 : 0,
			})?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", SHARE_DIALOG_ID).children("Share dashboard"),
					DialogDescription(h, "dialog", SHARE_DIALOG_ID).children(
						"Anyone you share with sees this dashboard's data, but cannot edit it.",
					),
				),
				DialogPanel(h, "dialog", SHARE_DIALOG_ID, { className: "space-y-4" }).children(
					...PanelContent(h, options),
				),
				DialogFooter(h, "dialog").children(
					Button(h, { variant: "outline" }, ["Done"]).on("click", ViewMessage.ClosedShareDialog()),
				),
			) ?? h.text(""),
	})
