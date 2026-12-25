/** The pieces every part of the migration page is built from. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import type * as Policy from "@maple/domain/policy"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { CopyButtonView } from "@maple/views/kit/CopyButton"
import { Button } from "@maple/views/kit/Button"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { GatedControl } from "../../kit/GatedControl"
import type { Grants } from "../../kit/session-grants"
import type { PageState } from "./def"
import type { CopyState } from "./copy-flow"
import { type ChangeKind, type CopySource, type ItemFilter, MigrationMessage } from "./messages"

export type H = Html.H<MigrationMessage>
export type Part = View.Content<MigrationMessage>

export const KIND_ICON = {
	dashboard: "GridSquareCirclePlusIcon",
	alert: "BellIcon",
	slo: "GaugeIcon",
	monitor: "GlobePointerIcon",
	issue: "CircleWarningIcon",
	other: "PlugIcon",
} as const satisfies { readonly [Kind in MigrationItemKind]: IconName }

export const EVERY_ITEM: ItemFilter = { kind: null, state: null, checkState: null }

export const openItems = (filter: Partial<ItemFilter>) =>
	MigrationMessage.OpenedItems({ filter: { ...EVERY_ITEM, ...filter } })

type RowOptions = Readonly<{
	icon: IconName
	iconClass?: string | undefined
	title: string
	detail: string
	trailing?: Part | undefined
}>

/** An icon, a title over its explanation, and what is on the right. The text wraps; it is never cut. */
export const ExplainedRow = (h: H, options: RowOptions) =>
	HStack(h, { as: "li", gap: "3", wrap: true, className: "px-4 py-2" }).children(
		HStack(h, { gap: "4", grow: true, className: "min-w-40" }).children(
			Icon(h, options.icon, {
				size: 16,
				className: cn("shrink-0", options.iconClass ?? "text-muted-foreground"),
			}),
			VStack(h, { gap: "0.5", shrink: true }).children(
				Typography(h, { size: "ui", weight: "medium" }).children(options.title),
				Typography(h, { size: "xs", tone: "muted" }).children(options.detail),
			),
		),
		options.trailing,
	)

/** A label and its figure, as a bill lists them. */
export const FigureRow = (
	h: H,
	options: Readonly<{ label: string; value: string; isTotal?: boolean | undefined }>,
) =>
	HStack(h, { as: "li", gap: "3", justify: "between", className: "px-4 py-2.5" }).children(
		Typography(h, {
			size: "ui",
			tone: options.isTotal === true ? "foreground" : "muted",
			weight: options.isTotal === true ? "medium" : "normal",
			className: "wrap-anywhere",
		}).children(options.label),
		Typography(h, {
			size: "ui",
			numeric: true,
			align: "right",
			weight: options.isTotal === true ? "medium" : "normal",
			className: "shrink-0",
		}).children(options.value),
	)

export const RowList = (h: H, rows: ReadonlyArray<Part>) =>
	DividedList(h, { as: "ul", bordered: false }).children(rows)

/** A quiet line inside a panel. */
export const PanelNote = (h: H, text: string) =>
	Typography(h, { as: "p", size: "xs", tone: "muted", className: "px-4 py-2.5" }).children(text)

type CopyPromptOptions<M> = Readonly<{
	source: CopySource
	label: string
	copiedLabel?: string | undefined
	onCopy: M
	variant: "default" | "outline" | "ghost"
	size?: "sm" | "default" | undefined
	className?: string | undefined
}>

/** Asks for a code and copies the prompt with it; its own label says how that went. */
export const CopyPromptButton = <M>(
	h: Html.H<M>,
	{ grants, model }: Grants & Readonly<{ model: Pick<CopyState, "copied" | "minting"> }>,
	options: CopyPromptOptions<M>,
) =>
	GatedControl(
		h,
		{ grants },
		"integrations:manage",
		(isDisabled) => {
			const { source, label, copiedLabel, onCopy, variant, className } = options
			const size = options.size ?? "default"
			const { minting, copied } = model
			if (isDisabled || minting === source)
				return Button(h, { variant, size, className, isDisabled, isLoading: minting === source }, [
					Icon(h, "CopyIcon"),
					label,
				])
			return (
				CopyButtonView(h, {
					status: copied.source === source ? copied.status : "idle",
					label: "prompt",
					idleLabel: label,
					copiedLabel,
					variant,
					size,
					className,
					keepsFillInk: variant === "default",
				})
					// Else every one of these buttons is announced as "Copy prompt".
					.attr("aria-label", label)
					.on("click", onCopy)
			)
		},
		{ className: options.className },
	)

type ChangeButtonOptions = Readonly<{
	label: string
	icon?: IconName | undefined
	kind: ChangeKind
	message: MigrationMessage
	variant?: "default" | "outline" | "ghost" | undefined
	size?: "sm" | "default" | undefined
	permission?: Policy.Permission | undefined
	/** Nothing is picked. */
	isOff?: boolean | undefined
}>

/** A button for one change: locked for who may not make it, off while another change is on its way. */
export const ChangeButton = (h: H, state: PageState, options: ChangeButtonOptions) =>
	GatedControl(h, state, options.permission ?? "integrations:manage", (isLocked) => {
		const { pending } = state.model
		const isDisabled = isLocked || options.isOff === true || pending !== null
		const button = Button(
			h,
			{
				variant: options.variant ?? "default",
				size: options.size ?? "default",
				isDisabled,
				isLoading: pending === options.kind,
			},
			[options.icon !== undefined && Icon(h, options.icon), options.label],
		)
		return isDisabled ? button : button.on("click", options.message)
	})

/** Turns on these alerts, from the page and from the list of them. */
export const TurnOnAlertsButton = (h: H, state: PageState, itemIds: ReadonlyArray<string>) =>
	ChangeButton(h, state, {
		label: `Turn on ${countLabel(itemIds.length, "alert")}`,
		kind: "enable_alerts",
		message: MigrationMessage.ClickedTurnOnAlerts({ itemIds }),
		permission: "alerts:manage",
		isOff: itemIds.length === 0,
	})

export const KindIcon = (h: H, kind: MigrationItemKind) =>
	Icon(h, KIND_ICON[kind], { size: 16, className: "shrink-0 text-muted-foreground" })
