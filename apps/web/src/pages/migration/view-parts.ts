/** The pieces every part of the migration page is built from. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import type * as Policy from "@maple/domain/policy"
import { countLabel } from "@maple/ui/lib/format"
import { CopyButtonView } from "@maple/views/kit/CopyButton"
import { Button } from "@maple/views/kit/Button"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { GatedControl } from "../../kit/GatedControl"
import type { Grants } from "../../kit/session-grants"
import type { PageState } from "./def"
import type { CopyState } from "./copy-flow"
import { type ChangeKind, type CopySource, MigrationMessage } from "./messages"

export type H = Html.H<MigrationMessage>
export type Part = View.Content<MigrationMessage>

const KIND_ICON = {
	dashboard: "GridSquareCirclePlusIcon",
	alert: "BellIcon",
	slo: "GaugeIcon",
	monitor: "GlobePointerIcon",
	issue: "CircleWarningIcon",
	other: "PlugIcon",
} as const satisfies { readonly [Kind in MigrationItemKind]: IconName }

type LineOptions = Readonly<{
	/** In front of the title: a tool's mark or a kind's icon. */
	mark?: Part | undefined
	title: string
	detail: string
	trailing?: Part | undefined
}>

/** A name, what there is to say about it and what is on the right, in the same columns as the row above. */
export const LineRow = (h: H, options: LineOptions) =>
	HStack(h, {
		as: "li",
		gap: "3",
		wrap: true,
		className: "min-h-10.5 px-4 py-1.5 @2xl/page:px-4.5",
	}).children(
		h.div
			.class(
				"flex min-w-40 flex-1 flex-col gap-x-4 gap-y-0.5 @2xl/page:flex-row @2xl/page:items-center",
			)
			.children(
				HStack(h, { gap: "2", className: "@2xl/page:w-60 @2xl/page:shrink-0" }).children(
					options.mark,
					Typography(h, { size: "ui", weight: "medium", className: "wrap-anywhere" }).children(
						options.title,
					),
				),
				Typography(h, { size: "ui", tone: "muted", className: "wrap-anywhere" }).children(
					options.detail,
				),
			),
		options.trailing,
	)

export const RowList = (h: H, rows: ReadonlyArray<Part>) =>
	DividedList(h, { as: "ul", bordered: false }).children(rows)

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
	/** What it is about, where several buttons have the same label. */
	about?: string | undefined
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
		).attr("aria-label", options.about === undefined ? undefined : `${options.label}: ${options.about}`)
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
