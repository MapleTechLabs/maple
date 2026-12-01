// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { ServiceLabelOptions as FoldkitServiceLabelOptions } from "../ui/service-label"
import { MiddleTruncate } from "./MiddleTruncate"
import { HStack } from "./Stack"
import { Typography } from "./Typography"
import { ServiceDot } from "./Values"

// `ServiceLabel` (Effect UI): a service as every page names it, its colour dot then its name, as
// `../ui/service-label`. A name too long for its lane truncates and keeps the whole name in `title`.

export type { ServiceLabelTruncate } from "../ui/service-label"

export type ServiceLabelOptions = Omit<FoldkitServiceLabelOptions<never>, "attributes">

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
