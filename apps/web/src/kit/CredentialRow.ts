// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { maskKey } from "@maple/views/kit/CopyableField"
import { CopyButtonModel, CopyIndicator, WaitCopyStatus, WriteClipboard } from "@maple/views/kit/CopyButton"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Number as Num, Schema, String as Str } from "effect"
import { REPLAY_BLOCK_CLASS } from "./replay-privacy"

// A credential row (Effect UI), as `page/settings/ingestion/view-keys`' `credentialRow`: a label, a
// badge, the value (masked until revealed) and its buttons. It owns the copy status, so the inline
// value and the trailing copy button never disagree.

export const CredentialRowProps = Schema.Struct({
	label: Schema.String,
	badge: Schema.String,
	badgeClass: Schema.String,
	/** `null` while the value is still loading (or failed to, with `isFailed`: the group shows the error). */
	value: Schema.NullOr(Schema.String),
	isFailed: Schema.optional(Schema.Boolean),
	isMasked: Schema.optional(Schema.Boolean),
	description: Schema.optional(Schema.String),
	isVisible: Schema.optional(Schema.Boolean),
	/** A reveal button that emits `ToggledVisibility`. */
	hasReveal: Schema.optional(Schema.Boolean),
	/** A regenerate button that emits `ClickedRegenerate`, or the same button locked with this reason. */
	regenerate: Schema.optional(
		Schema.Union([
			Schema.TaggedStruct("Enabled", {}),
			Schema.TaggedStruct("Locked", { denial: Schema.String }),
		]),
	),
	isDisabled: Schema.optional(Schema.Boolean),
})
export type CredentialRowProps = typeof CredentialRowProps.Type

const Msg = UiSchema.TaggedEnum({
	ClickedCopy: {},
	SucceededWriteClipboard: { generation: Schema.Finite },
	FailedWriteClipboard: { generation: Schema.Finite },
	CompletedWaitCopyStatus: { generation: Schema.Finite },
	ClickedReveal: {},
	ClickedRegenerate: {},
})

export const CredentialRowEvents = UiSchema.TaggedEnum({ ToggledVisibility: {}, ClickedRegenerate: {} })

const CredentialRowDef = Html.component({
	name: "CredentialRow",
	props: CredentialRowProps,
	model: CopyButtonModel,
	message: Msg,
	events: CredentialRowEvents,
})

export const CredentialRow = CredentialRowDef.make({
	init: () => ({ status: "idle", generation: 0 }),
	update: {
		ClickedCopy: ($) => {
			const value = $.props.value
			if (value === null) return $.model
			const generation = Num.increment($.model.generation)
			return $.evolve({ generation }).run(WriteClipboard.make({ text: value, generation }))
		},
		// A result shows only when it is the latest copy's; its hold starts with it.
		SucceededWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "copied" }).run(WaitCopyStatus.make({ generation }))
				: $.model,
		FailedWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "error" }).run(WaitCopyStatus.make({ generation }))
				: $.model,
		CompletedWaitCopyStatus: ($, { generation }) =>
			generation === $.model.generation ? $.evolve({ status: "idle" }) : $.model,
		ClickedReveal: ($) => $.emit(CredentialRowEvents.ToggledVisibility()),
		ClickedRegenerate: ($) => $.emit(CredentialRowEvents.ClickedRegenerate()),
	},
	view: (h, model) => {
		const props = h.props
		const { label, value } = props
		const isMasked = props.isMasked ?? false
		const isVisible = props.isVisible ?? false
		const disabled = props.isDisabled ?? false
		const isDisabled = disabled || value === null
		const status = model.status
		const isHidden = isMasked && !isVisible
		const isUnknown = value === null && props.isFailed === true
		const regenerateLabel = `Regenerate ${Str.toLowerCase(label)}`
		const regenerateIcon = Icon(h, "ArrowPathIcon", { className: "text-destructive" })
		const copyButton = IconButton(h, { variant: "outline", label: `Copy ${label}`, isDisabled }, [
			CopyIndicator(h, { status, iconSize: 13 }),
		])
		return HStack(h, {
			align: "center",
			wrap: true,
			className: "gap-x-3 gap-y-1.5 px-4 py-3 sm:flex-nowrap",
		}).children(
			h.span.class("w-full shrink-0 text-sm sm:w-32").children(label),
			Eyebrow(
				h,
				{ variant: "mono", className: cn("hidden w-14 shrink-0 sm:block", props.badgeClass) },
				[props.badge],
			),
			VStack(h, { gap: "0.5", align: "start", shrink: true, className: "grow basis-0" }).children(
				!isUnknown &&
					(value === null
						? Skeleton(h, { className: "h-4 w-40 max-w-full" })
						: Pressable(h, {
								isDisabled,
								label: `Copy ${label}`,
								// A revealed key is plain text, which the dashboard's own rrweb recording would capture.
								className: cn(
									isMasked && REPLAY_BLOCK_CLASS,
									"group/value text-muted-foreground hover:text-foreground active:text-foreground flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 text-left font-mono text-xs",
								),
							})
								.on("click", Msg.ClickedCopy())
								.children(
									h.span
										.class(isHidden ? "truncate" : "min-w-0 break-all")
										.children(isHidden ? maskKey(value) : value),
									CopyIndicator(h, {
										status,
										iconSize: 12,
										className: cn(
											"shrink-0 transition-opacity group-hover/value:opacity-100",
											status === "idle" && "opacity-0",
										),
									}),
								)),
				props.description !== undefined &&
					h.span
						.class("font-prose text-foreground-subtle text-2xs leading-3.5")
						.children(props.description),
			),
			// Nothing to copy, reveal or rotate while the key is unknown.
			HStack(h, { gap: "1.5", className: "shrink-0" }).children(
				!isUnknown && [
					props.hasReveal === true &&
						IconButton(
							h,
							{ variant: "outline", label: isVisible ? "Hide key" : "Reveal key", isDisabled },
							[
								Icon(h, "EyeIcon", {
									className: isVisible ? "text-foreground" : "text-muted-foreground",
								}),
							],
						).on("click", Msg.ClickedReveal()),
					value === null ? copyButton : copyButton.on("click", Msg.ClickedCopy()),
					props.regenerate?._tag === "Locked"
						? LockedControl(
								h,
								props.regenerate.denial,
								IconButton(
									h,
									{
										variant: "outline",
										label: regenerateLabel,
										isDisabled: true,
										hasTooltip: false,
									},
									[regenerateIcon],
								),
							)
						: props.regenerate?._tag === "Enabled" &&
							IconButton(
								h,
								{ variant: "outline", label: regenerateLabel, isDisabled: disabled },
								[regenerateIcon],
							).on("click", Msg.ClickedRegenerate()),
				],
			),
		)
	},
})
