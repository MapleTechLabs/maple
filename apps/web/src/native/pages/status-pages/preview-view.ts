// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The live preview's controls and frames (Effect UI), as `page/status-pages/shared/preview`. */
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { PREVIEW_FRAME_TAG } from "./preview-frame-element"
import {
	PREVIEW_FRAME_ID,
	PREVIEW_STATES,
	type PreviewScheme,
	type PreviewState,
	type PreviewWidth,
} from "./preview-model"

/** `<maple-preview-frame>`, the double-buffered frame (`preview-frame-element`). */
const PreviewFrameElement = Html.customElement({ tag: PREVIEW_FRAME_TAG })

export type PreviewControlsOptions<M> = Readonly<{
	state: PreviewState
	width: PreviewWidth
	/** `null` on a page with a fixed mode: there is no scheme to pick. */
	scheme: PreviewScheme | null
	onState: (state: PreviewState) => M
	onWidth: (width: PreviewWidth) => M
	onScheme: (scheme: PreviewScheme) => M
}>

/** The preview's own switches: which state, width and (for an Auto page) scheme it draws. None is a page edit. */
export const PreviewControls = <M>(h: Html.H<M>, options: PreviewControlsOptions<M>) =>
	HStack(h, { gap: "2", wrap: true, justify: "end" }).children(
		SegmentedSelect(h, {
			size: "xs",
			ariaLabel: "Preview state",
			value: options.state,
			onChange: options.onState,
			options: PREVIEW_STATES,
		}),
		SegmentedSelect(h, {
			size: "xs",
			ariaLabel: "Preview width",
			value: options.width,
			onChange: options.onWidth,
			options: [
				{ value: "desktop", label: "Desktop" },
				{ value: "mobile", label: "Mobile" },
			],
		}),
		options.scheme !== null &&
			SegmentedSelect(h, {
				size: "xs",
				ariaLabel: "Preview mode",
				value: options.scheme,
				onChange: options.onScheme,
				options: [
					{ value: "light", label: "Light" },
					{ value: "dark", label: "Dark" },
				],
			}),
	)

/** Said under a preview that is not showing the live state, so an example is never read as real. */
export const PreviewExampleNote = <M>(h: Html.H<M>, state: PreviewState) =>
	state !== "live" &&
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		"Showing an example state. Visitors still see the live page.",
	)

export type PreviewFrameOptions = Readonly<{
	document: string
	title: string
	className?: string | undefined
	isSelectable?: boolean | undefined
	/** Lets the document's `opensLinks` open a new tab, outside the sandbox. */
	opensLinks?: boolean | undefined
	width?: PreviewWidth | undefined
}>

/** The sandboxed frame: scripts run so the page pages its bars, but it can reach nothing of ours. */
export const PreviewFrame = <M>(h: Html.H<M>, options: PreviewFrameOptions) =>
	PreviewFrameElement(h).attrs({
		"frame-id": options.isSelectable === true ? PREVIEW_FRAME_ID : undefined,
		"frame-title": options.title,
		sandbox:
			options.opensLinks === true
				? "allow-scripts allow-popups allow-popups-to-escape-sandbox"
				: "allow-scripts",
		// The Slack command's Copy button; without it the button selects the command instead.
		allow: "clipboard-write",
		srcdoc: options.document,
		"data-width": options.width ?? "desktop",
		class: cn(
			"relative block w-full overflow-hidden rounded-lg border bg-background",
			options.width === "mobile" && "mx-auto max-w-sm",
			options.className,
		),
	})

/**
 * A small inert frame (the access gate as visitors meet it): fully sandboxed, no scripts, and it
 * takes no clicks, so nothing in it navigates the frame.
 */
export const FragmentFrame = <M>(
	h: Html.H<M>,
	options: Readonly<{ document: string; title: string; className?: string | undefined }>,
) =>
	h.iframe.attrs({
		title: options.title,
		sandbox: "",
		tabindex: "-1",
		srcdoc: options.document,
		class: cn("pointer-events-none block w-full rounded-lg border bg-background", options.className),
	})

/** A setting's preview: a label, then the part of the page the setting changes. */
export const OnYourPage = <M>(h: Html.H<M>, preview: View.Content<M>, label = "On your page") =>
	VStack(h, { gap: "1.5" }).children(Eyebrow(h, {}, [label]), preview)
