// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import { Effect, Queue, Schema, Stream } from "effect"
import { pinAboveOverlays } from "../ui/overlay/top-layer"
import { measure } from "../ui/toast"

// The toast stack's DOM work (Effect UI): the portal to `<body>`, kept above overlays, and the
// measured height, as the Mounts of `../ui/toast`. The stack's state stays in that module's Model.

export {
	add,
	close,
	descriptionId,
	init,
	isExpanded,
	LIMIT,
	Message as ToastMessage,
	type AddOptions,
	type Model as ToastModel,
	nextToastId,
	type Toast,
	type ToastType,
	titleId,
} from "../ui/toast"

/**
 * `Toast.Portal`: the region lives at the end of `<body>` while it is mounted, kept above overlays
 * in the top layer. It reports nothing.
 */
export const PortalToasts = Mount.makeStream(
	"PortalToasts",
	// The portal's `data-slot`, so the free and the anchored region are two mounts a test can name.
	{ args: { slot: Schema.String } },
	(node: Element) =>
		Stream.callback<never>(() =>
			Effect.andThen(
				Effect.acquireRelease(
					Effect.sync(() => document.body.appendChild(node)),
					() => Effect.sync(() => node.remove()),
				),
				pinAboveOverlays(node),
			),
		),
)

/** `recalculateHeight`: the toast's natural height, again whenever its content resizes. */
export const MeasureToast = Mount.makeStream(
	"MeasureToast",
	{ args: { toastId: Schema.String } },
	(node: HTMLElement) =>
		Stream.callback<number>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const observer = new ResizeObserver(() => {
						Queue.offerUnsafe(queue, measure(node))
					})
					if (node.firstElementChild !== null) observer.observe(node.firstElementChild)
					return observer
				}),
				(observer) => Effect.sync(() => observer.disconnect()),
			),
		),
)
