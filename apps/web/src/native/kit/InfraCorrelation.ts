// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import type { InfraCorrelation } from "../../page/kit/infra-correlation/correlations"
import { correlationHref, LINK_CLASS } from "../../page/kit/infra-correlation/view"
import { docsUrl } from "../../page/kit/docs"

// The infra correlation panel's frame (Effect UI), as `page/kit/infra-correlation/view`: each
// correlation's header above its charts, and the empty state. The charts themselves wait for the
// Kubernetes and host chart ports.

/** A correlation's title, its infra link and its identifier, above its charts. */
export const InfraCorrelationHeader = <M>(h: Html.H<M>, correlation: InfraCorrelation) =>
	h.div.class("space-y-0.5").children(
		h.div
			.class("flex items-center justify-between gap-2")
			.children(
				h.span.class("text-xs font-medium text-foreground").children(correlation.title),
				h.a
					.attrs({ href: correlationHref(correlation), class: LINK_CLASS })
					.children("View in Infrastructure", Icon(h, "ExternalLinkIcon", { size: 12 })),
			),
		TruncatedText(h, {
			text: correlation.identifier,
			mono: true,
			className: "text-2xs text-muted-foreground",
		}),
	)

/** One correlation: its header, then `charts`; keyed by kind and identifier. */
export const InfraCorrelationSection = <M>(
	h: Html.H<M>,
	correlation: InfraCorrelation,
	charts: View.Content<M>,
) =>
	h.section
		.key(`${correlation.kind}:${correlation.identifier}`)
		.class("space-y-2")
		.children(InfraCorrelationHeader(h, correlation), charts)

/** No resource attribute links the record to infrastructure. */
export const InfraCorrelationEmpty = <M>(h: Html.H<M>) =>
	EmptyMessage(h, { dashed: true, className: "flex flex-col items-center gap-2 py-12" }).children(
		h.p.children("No Kubernetes, container, or host metadata on this record"),
		h.p
			.class("text-xs")
			.children(
				"Set host.name, container.id or k8s.pod.name as resource attributes to link records to infrastructure.",
			),
		DocsLink(h, docsUrl("otelConventions")),
	)
