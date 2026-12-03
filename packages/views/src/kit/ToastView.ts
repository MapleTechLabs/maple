// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option, String as Str } from "effect"
import { buttonVariants } from "../ui/button.styles"
import {
	descriptionId,
	isExpanded,
	type Message as ToastMessage,
	Message,
	type Model,
	titleId,
	type Toast,
	type ToastType,
} from "../ui/toast.helpers"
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
} from "../ui/toast.styles"
import { ICONS, type Placement, placements, POSITION, rootStyle } from "../ui/toast-view.helpers"
import { Icon } from "./Icon"
import { styleText } from "./style-text"
import { MeasureToast, PortalToasts } from "./Toast"

// The toast regions (Effect UI), free and anchored, at the bottom right, drawn from the toast
// stack's Model as `../ui/toast-view` draws them. `toMessage` lifts the stack's messages into the
// owner's; the owner runs `../ui/toast`'s update. A view, not a second host: the stack stays one.

/** The action's classes once each: `buttonVariants` repeats a few, and Foldkit's class list drops repeats. */
const ACTION_CLASS = Arr.join(Arr.dedupe(Str.split(" ")(buttonVariants({ size: "xs" }))), " ")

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
				),
		)
}

/** `Toast.Portal` + `Toast.Viewport`: the bottom-right "Notifications" region and its toasts. */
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
