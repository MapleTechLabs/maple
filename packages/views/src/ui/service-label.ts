import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { middleTruncate } from "./middle-truncate"
import { hstack } from "./stack"
import { typography } from "./typography"
import { serviceDot } from "./values"
import { type ServiceLabelBaseOptions } from "./service-label.helpers"
export { type ServiceLabelTruncate, type ServiceLabelBaseOptions } from "./service-label.helpers"

export type ServiceLabelOptions<M> = ServiceLabelBaseOptions &
	Readonly<{
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
	}>

/** A service as every page names it: the colour dot and the name, the full name on hover when it truncates. */
export const serviceLabel = <M>(
	h: HtmlBuilder<M>,
	options: ServiceLabelOptions<M>,
	trailing: ReadonlyArray<Html> = [],
): Html => {
	const truncate = options.truncate ?? "end"
	const name =
		truncate === "middle"
			? typography(
					h,
					{ size: options.size, tone: options.tone, weight: options.weight, className: "min-w-0" },
					[middleTruncate(h, { text: options.serviceName })],
				)
			: typography(
					h,
					{
						size: options.size,
						tone: options.tone,
						weight: options.weight,
						truncate: truncate === "end",
						className: truncate === "end" ? "min-w-0" : "whitespace-nowrap",
					},
					[options.serviceName],
				)
	return hstack(
		h,
		{
			gap: "1.5",
			as: "span",
			shrink: truncate !== "none",
			className: options.className,
			attributes: [
				...(truncate === "end" ? [h.Title(options.serviceName)] : []),
				...(options.attributes ?? []),
			],
		},
		[serviceDot(h, { serviceName: options.serviceName, size: options.dot }), name, ...trailing],
	)
}
