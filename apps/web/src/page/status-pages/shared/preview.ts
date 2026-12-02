import { cn } from "@maple/ui/lib/utils"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { segmentedSelect } from "@maple/views/ui/segmented-select"
import { hstack, vstack } from "@maple/views/ui/stack"
import { typography } from "@maple/views/ui/typography"
import type { Html, HtmlBuilder } from "foldkit/html"
import {
	PREVIEW_FRAME_ID,
	PREVIEW_STATES,
	type PreviewScheme,
	type PreviewState,
	type PreviewWidth,
} from "../../../native/pages/status-pages/preview-model"
import { previewFrameElement } from "./preview-frame-element"

export * from "../../../native/pages/status-pages/preview-model"

/** The preview's own switches: which state, width and (for an Auto page) scheme it draws. None is a page edit. */
export const previewControls = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		state: PreviewState
		width: PreviewWidth
		/** `null` on a page with a fixed mode: there is no scheme to pick. */
		scheme: PreviewScheme | null
		onState: (state: PreviewState) => M
		onWidth: (width: PreviewWidth) => M
		onScheme: (scheme: PreviewScheme) => M
	}>,
): Html =>
	hstack(h, { gap: "2", wrap: true, justify: "end" }, [
		segmentedSelect(h, {
			size: "xs",
			ariaLabel: "Preview state",
			value: options.state,
			onChange: options.onState,
			options: PREVIEW_STATES,
		}),
		segmentedSelect(h, {
			size: "xs",
			ariaLabel: "Preview width",
			value: options.width,
			onChange: options.onWidth,
			options: [
				{ value: "desktop", label: "Desktop" },
				{ value: "mobile", label: "Mobile" },
			],
		}),
		...(options.scheme === null
			? []
			: [
					segmentedSelect(h, {
						size: "xs",
						ariaLabel: "Preview mode",
						value: options.scheme,
						onChange: options.onScheme,
						options: [
							{ value: "light", label: "Light" },
							{ value: "dark", label: "Dark" },
						],
					}),
				]),
	])

/** Said under a preview that is not showing the live state, so an example is never read as real. */
export const previewExampleNote = <M>(h: HtmlBuilder<M>, state: PreviewState): ReadonlyArray<Html> =>
	state === "live"
		? []
		: [
				typography(h, { size: "xs", tone: "muted", as: "p" }, [
					"Showing an example state. Visitors still see the live page.",
				]),
			]

/** The sandboxed frame: scripts run so the page pages its bars, but it can reach nothing of ours. */
export const previewFrame = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		document: string
		title: string
		className?: string
		isSelectable?: boolean
		/** Lets the document's `opensLinks` open a new tab, outside the sandbox. */
		opensLinks?: boolean
		width?: PreviewWidth
	}>,
): Html =>
	previewFrameElement.withMessage(h)([
		...(options.isSelectable === true ? [h.Attribute("frame-id", PREVIEW_FRAME_ID)] : []),
		h.Attribute("frame-title", options.title),
		h.Sandbox(
			options.opensLinks === true
				? "allow-scripts allow-popups allow-popups-to-escape-sandbox"
				: "allow-scripts",
		),
		// The Slack command's Copy button; without it the button selects the command instead.
		h.Allow("clipboard-write"),
		h.Srcdoc(options.document),
		h.DataAttribute("width", options.width ?? "desktop"),
		h.Class(
			cn(
				"relative block w-full overflow-hidden rounded-lg border bg-background",
				options.width === "mobile" && "mx-auto max-w-sm",
				options.className,
			),
		),
	])

/**
 * A small inert frame (the access gate as visitors meet it): fully sandboxed, no scripts, and it
 * takes no clicks, so nothing in it navigates the frame.
 */
export const fragmentFrame = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ document: string; title: string; className?: string }>,
): Html =>
	h.iframe(
		[
			h.Title(options.title),
			h.Sandbox(""),
			h.Tabindex(-1),
			h.Srcdoc(options.document),
			h.Class(
				cn("pointer-events-none block w-full rounded-lg border bg-background", options.className),
			),
		],
		[],
	)

/** A setting's preview: a label, then the part of the page the setting changes. */
export const onYourPage = <M>(h: HtmlBuilder<M>, preview: Html, label = "On your page"): Html =>
	vstack(h, { gap: "1.5" }, [eyebrow(h, {}, [label]), preview])
