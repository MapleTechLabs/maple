// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A Google Cloud failure in the API's own words, laid out to be scanned (Effect UI), as `gcp/gcp-message`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { gcpMessageParts } from "../../../../page/infra-integrations/gcp/connector-state"
import { NOTE_LIST } from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import { AppRoute, hrefOf } from "../../../../route"

const GCP_LINK = "underline underline-offset-2 hover:no-underline active:no-underline"
const BILLING_PAGE = "Settings, Billing"
const LINK_PATTERN = new RegExp(`(https://[^\\s)]*[^\\s).,]|${BILLING_PAGE})`)

const ExternalLink = <M>(h: Html.H<M>, href: string, text: string) =>
	h.a
		.attrs({
			class: cn(GCP_LINK, text !== href && "whitespace-nowrap"),
			href,
			rel: "noreferrer",
			target: "_blank",
		})
		.children(
			text,
			h.span
				.class("whitespace-nowrap")
				.children(
					"⁠",
					Icon(h, "ExternalLinkIcon", { size: 12, className: "ml-1 inline align-[-1px]" }),
				),
		)

const linked = <M>(h: Html.H<M>, text: string): ReadonlyArray<View.Content<M> | string> =>
	Arr.map(Str.split(LINK_PATTERN)(text), (part, index) =>
		index % 2 === 0
			? part
			: part === BILLING_PAGE
				? h.a
						.attrs({
							class: GCP_LINK,
							href: hrefOf(AppRoute.Settings({ search: { tab: "billing" } })),
						})
						.children(part)
				: ExternalLink(
						h,
						part,
						Str.startsWith("https://console.cloud.google.com/")(part)
							? "Google Cloud console"
							: part,
					),
	)

/** The headline, then its sentences (one paragraph, or a list), then the answer line. */
export const GcpMessage = <M>(h: Html.H<M>, text: string) => {
	const { headline, body, answer } = gcpMessageParts(text)
	return VStack(h, { gap: "1", className: "[overflow-wrap:anywhere]" }).children(
		Typography(h, { tone: "foreground", weight: "medium", as: "p", className: "text-pretty" }).children(
			...linked(h, headline),
		),
		...(body.length === 0
			? []
			: body.length === 1
				? [
						Typography(h, { tone: "muted", as: "p", className: "text-pretty" }).children(
							...linked(h, body[0] ?? ""),
						),
					]
				: [
						h.ul
							.class(NOTE_LIST)
							.children(...Arr.map(body, (sentence) => h.li.children(...linked(h, sentence)))),
					]),
		...(answer === null
			? []
			: [Typography(h, { size: "2xs", tone: "subtle", as: "p" }).children(answer)]),
	)
}
