// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Array as Arr } from "effect"
import { encode } from "uqr"

// `QrCode` (Effect UI): a value as a QR code, one `<path>` in `currentColor`, as `../ui/qr-code`.

/** The code; `label` is its accessible name and `className` its size. */
export const QrCode = <M>(
	h: Html.H<M>,
	options: Readonly<{ value: string; label: string; className?: string | undefined }>,
) => {
	const result = encode(options.value, { border: 1 })
	// A 1x1 square per dark module.
	const path = Arr.join(
		Arr.flatMap(result.data, (row, y) =>
			Arr.map(row, (isDark, x) => (isDark ? `M${x} ${y}h1v1h-1z` : "")),
		),
		"",
	)
	return h.svg
		.attrs({
			xmlns: "http://www.w3.org/2000/svg",
			viewBox: `0 0 ${result.size} ${result.size}`,
			class: options.className,
			"shape-rendering": "crispEdges",
			role: "img",
			"aria-label": options.label,
		})
		.children(h.path.attrs({ d: path, fill: "currentColor" }))
}
