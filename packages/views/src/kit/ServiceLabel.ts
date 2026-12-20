import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { MiddleTruncate } from "./MiddleTruncate"
import { HStack } from "./Stack"
import { Typography } from "./Typography"
import { ServiceDot } from "./Values"
import { type TypographySize, type TypographyTone, type TypographyWeight } from "./typography.helpers"
import { type ServiceDotSize } from "./values.helpers"
// `ServiceLabel` (Effect UI): a service as every page names it, its colour dot then its name, as
// `../ui/service-label`. A name too long for its lane truncates and keeps the whole name in `title`.

// Every page names a service the same way: its colour dot, then its name in the surrounding
// face. A name too long for its lane truncates and keeps the whole name in `title`.

export type ServiceLabelTruncate = "end" | "middle" | "none"

type ServiceLabelBaseOptions = Readonly<{
	serviceName: string
	/** The dot's size; `lg` sits beside a page title. */
	dot?: ServiceDotSize
	size?: TypographySize
	tone?: TypographyTone
	weight?: TypographyWeight
	/** `end` (the default) ellipsizes the tail, `middle` keeps the tail readable, `none` never cuts. */
	truncate?: ServiceLabelTruncate
	/** Layout only: the lane's width, `shrink-0`, margins. */
	className?: string
}>

export type ServiceLabelOptions = ServiceLabelBaseOptions

/** The dot, the name and `trailing`; the row's builder comes back for the caller's attributes. */
export const ServiceLabel = <M>(
	h: Html.H<M>,
	options: ServiceLabelOptions,
	trailing: View.Children<M, never> = [],
) => {
	const truncate = options.truncate ?? "end"
	const look = { size: options.size, tone: options.tone, weight: options.weight }
	const name =
		truncate === "middle"
			? Typography(h, { ...look, className: "min-w-0" }).children(
					MiddleTruncate(h, { text: options.serviceName }),
				)
			: Typography(h, {
					...look,
					truncate: truncate === "end",
					className: truncate === "end" ? "min-w-0" : "whitespace-nowrap",
				}).children(options.serviceName)
	return HStack(h, {
		gap: "1.5",
		as: "span",
		shrink: truncate !== "none",
		className: options.className,
	})
		.attrs({ title: truncate === "end" ? options.serviceName : undefined })
		.children(ServiceDot(h, { serviceName: options.serviceName, size: options.dot }), name, trailing)
}
