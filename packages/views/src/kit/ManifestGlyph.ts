// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { ChatConnectorManifest } from "@maple/chat-platform/manifests"
import { Array as Arr } from "effect"

// `ManifestGlyph` (Effect UI): a chat connector's icon, one `<svg>` from its manifest's path data,
// as `../ui/manifest-glyph`. `monochrome` drops the brand fills.

export type ManifestGlyphOptions = Readonly<{
	className?: string | undefined
	monochrome?: boolean | undefined
}>

export const ManifestGlyph = <M>(
	h: Html.H<M>,
	manifestIcon: ChatConnectorManifest["icon"],
	size: number,
	options: ManifestGlyphOptions = {},
) =>
	h.svg
		.attrs({
			xmlns: "http://www.w3.org/2000/svg",
			viewBox: manifestIcon.viewBox,
			width: String(size),
			height: String(size),
			class: options.className,
			fill: "currentColor",
			"aria-hidden": "true",
		})
		.children(
			Arr.map(manifestIcon.paths, (path) =>
				h.path.attrs({
					d: path.d,
					fill: options.monochrome === true ? undefined : path.fill,
				}),
			),
		)
