import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option, String as Str, Number as Num, Array } from "effect"
import { buttonVariants } from "./button.styles"
import {
	descriptionId,
	isExpanded,
	type Message as ToastMessage,
	Message,
	type Model,
	titleId,
	type Toast,
	type ToastType,
	LIMIT,
} from "./toast.helpers"
import {
	toastBodyStyles,
	toastContentStyles,
	toastDescriptionStyles,
	toastIconGlyphStyles,
	toastIconStyles,
	toastRootStyles,
	toastTextStyles,
	toastTitleStyles,
	toastViewportAnchoredStyles,
	toastViewportStyles,
} from "./toast.styles"
import { Icon } from "./Icon"
import { styleText } from "./style-text"
import { MeasureToast, PortalToasts } from "./Toast"
import { type IconName } from "./icon.helpers"
// The toast regions (Effect UI), free and anchored, at the bottom right, drawn from the toast
// stack's Model as `../ui/toast-view` draws them. `toMessage` lifts the stack's messages into the
// owner's; the owner runs `../ui/toast`'s update. A view, not a second host: the stack stays one.

/** The action's classes once each: `buttonVariants` repeats a few, and Foldkit's class list drops repeats. */
const ACTION_CLASS = Arr.join(Arr.dedupe(Str.split(" ")(buttonVariants({ size: "xs" }))), " ")

const CLOSE_CLASS = Arr.join(
	Arr.dedupe(Str.split(" ")(buttonVariants({ size: "icon-xs", variant: "ghost" }))),
	" ",
)

type ToMessage<M> = (message: ToastMessage) => M

/** The live-region attributes both Base UI viewports carry. */
const REGION = {
	"aria-atomic": "false",
	"aria-label": "Notifications",
	"aria-live": "polite",
	"aria-relevant": "additions text",
} as const

const typeAttribute = (type: ToastType) => (type === "default" ? {} : { "data-type": type })

const ToastIcon = <M>(h: Html.H<M>, type: ToastType) =>
	type !== "default" &&
	h.div
		.attrs({ class: toastIconStyles, "data-slot": "toast-icon" })
		.children(Icon(h, ICONS[type], { className: toastIconGlyphStyles }))

const ToastRoot = <M>(
	h: Html.H<M>,
	model: Model,
	toast: Toast,
	placement: Placement,
	toMessage: ToMessage<M>,
) => {
	const isExpandedNow = isExpanded(model)
	const flag = (isSet: boolean) => (isSet ? "" : undefined)
	return h.div
		.key(toast.id)
		.attrs({
			// Base UI's `Toast.Description` renders nothing for a toast without one.
			"aria-describedby": toast.description === "" ? undefined : descriptionId(toast.id),
			"aria-labelledby": titleId(toast.id),
			"aria-modal": "false",
			class: cn(...toastRootStyles),
			"data-expanded": flag(isExpandedNow),
			"data-limited": flag(placement.isLimited),
			inert: flag(placement.isLimited),
			"data-position": POSITION,
			"data-starting-style": flag(toast.phase === "Starting"),
			"data-ending-style": flag(toast.phase === "Ending"),
			...typeAttribute(toast.type),
			role: "dialog",
			style: styleText(rootStyle(toast, placement)),
			tabindex: "0",
		})
		.onMount(
			MeasureToast({ toastId: toast.id }).pipe(
				Mount.map((height) => toMessage(Message.MeasuredToast({ toastId: toast.id, height }))),
			),
		)
		.on(
			"keydown",
			({ key }) =>
				key === "Escape" ? toMessage(Message.PressedToastEscape({ toastId: toast.id })) : undefined,
			{ preventDefault: true },
		)
		.children(
			h.div
				.attrs({
					class: toastContentStyles,
					"data-behind": flag(placement.visibleIndex > 0),
					"data-expanded": flag(isExpandedNow),
				})
				.children(
					h.div.class(toastBodyStyles).children(
						ToastIcon(h, toast.type),
						h.div.class(toastTextStyles).children(
							h.h2
								.attrs({
									class: toastTitleStyles,
									"data-slot": "toast-title",
									...typeAttribute(toast.type),
									id: titleId(toast.id),
								})
								.children(toast.title),
							toast.description !== "" &&
								h.p
									.attrs({
										class: toastDescriptionStyles,
										"data-slot": "toast-description",
										...typeAttribute(toast.type),
										id: descriptionId(toast.id),
									})
									.children(toast.description),
						),
					),
					toast.actionLabel !== null &&
						h.button
							.attrs({
								class: ACTION_CLASS,
								"data-slot": "toast-action",
								tabindex: "0",
								type: "button",
							})
							.on("click", toMessage(Message.ClickedToastAction({ toastId: toast.id })))
							.children(toast.actionLabel),
					h.button
						.attrs({
							"aria-label": "Dismiss notification",
							class: cn(
								CLOSE_CLASS,
								"shrink-0 text-muted-foreground hover:text-foreground active:text-foreground",
							),
							"data-slot": "toast-close",
							tabindex: "0",
							type: "button",
						})
						.on("click", toMessage(Message.ClickedToastClose({ toastId: toast.id })))
						.children(Icon(h, "XmarkIcon", { size: 12 })),
				),
		)
}

/** `Toast.Portal` + `Toast.Viewport`: the bottom-right "Notifications" region and its toasts. */

// The toast regions, free and anchored, at the bottom right.
const POSITION = "bottom-right"

const ICONS = {
	error: "CircleXmarkIcon",
	info: "CircleInfoIcon",
	loading: "LoaderIcon",
	success: "CircleCheckIcon",
	warning: "AlertWarningIcon",
} as const satisfies Record<Exclude<ToastType, "default">, IconName>

/** Base UI's toast metadata: stacking index among live toasts, offset from the heights before it. */
type Placement = Readonly<{ index: number; visibleIndex: number; offsetY: number; isLimited: boolean }>

const placements = (toasts: ReadonlyArray<Toast>): ReadonlyArray<Placement> =>
	Array.mapAccum(toasts, { visible: 0, offsetY: 0 }, (state, toast, index) => {
		const isEnding = toast.phase === "Ending"
		const placement = {
			index,
			visibleIndex: isEnding ? -1 : state.visible,
			offsetY: state.offsetY,
			isLimited: !isEnding && state.visible >= LIMIT,
		}
		return [
			{
				visible: isEnding ? state.visible : Num.increment(state.visible),
				offsetY: Num.sum(state.offsetY, toast.height ?? 0),
			},
			placement,
		]
	})[1]

/** The root's CSS variables; `--toast-height` only once the toast has been measured. */
const rootStyle = (toast: Toast, placement: Placement): Record<string, string> => {
	const style = {
		"--toast-swipe-movement-x": "0px",
		"--toast-swipe-movement-y": "0px",
		"--toast-index": String(toast.phase === "Ending" ? placement.index : placement.visibleIndex),
		"--toast-offset-y": `${placement.offsetY}px`,
	}
	return toast.height === null ? style : { ...style, "--toast-height": `${toast.height}px` }
}

export const ToastRegion = <M>(h: Html.H<M>, model: Model, toMessage: ToMessage<M>) => {
	const frontmost = Option.flatMapNullishOr(Arr.head(model.toasts), (toast) => toast.height)
	return h.div
		.attrs({ "data-base-ui-portal": "", "data-slot": "toast-portal", id: `${model.id}-portal` })
		.onMount(PortalToasts({ slot: "toast-portal" }))
		.children(
			h.div
				.attrs({
					...REGION,
					class: cn(...toastViewportStyles),
					"data-position": POSITION,
					"data-slot": "toast-viewport",
					role: "region",
					style: Option.getOrUndefined(
						Option.map(frontmost, (height) =>
							styleText({ "--toast-frontmost-height": `${height}px` }),
						),
					),
					tabindex: "-1",
				})
				.on("pointerenter", toMessage(Message.EnteredViewport()))
				.on("pointerleave", toMessage(Message.LeftViewport()))
				// `within` is true for focus moving between the region's own toasts.
				.on("focusin", ({ within }) => (within ? undefined : toMessage(Message.FocusedViewport())))
				.on("focusout", ({ within }) => (within ? undefined : toMessage(Message.BlurredViewport())))
				.children(
					Arr.zipWith(model.toasts, placements(model.toasts), (toast, placement) =>
						ToastRoot(h, model, toast, placement, toMessage),
					),
				),
		)
}

/** The region for toasts pinned to an element (none are anchored yet). */
export const ToastAnchoredRegion = <M>(h: Html.H<M>, model: Model) =>
	h.div
		.attrs({
			"data-base-ui-portal": "",
			"data-slot": "toast-portal-anchored",
			id: `${model.id}-portal-anchored`,
		})
		.onMount(PortalToasts({ slot: "toast-portal-anchored" }))
		.children(
			h.div.attrs({
				...REGION,
				class: toastViewportAnchoredStyles,
				"data-slot": "toast-viewport-anchored",
				role: "region",
				tabindex: "-1",
			}),
		)

/** Both regions, in order, for a root view (the app shell or a lab page). */
export const ToastRegions = <M>(h: Html.H<M>, model: Model, toMessage: ToMessage<M>) => [
	ToastAnchoredRegion(h, model),
	ToastRegion(h, model, toMessage),
]
