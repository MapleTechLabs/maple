// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// Connect-flow pieces the integration cards share (Effect UI), as `page/kit/connect-flow`'s
// `whereToFind` and `page/integrations/kit/notice`.

/** A quiet external link to where a credential is made, beside its field's label. */
export const WhereToFind = <M>(h: Html.H<M>, label: string, href: string) =>
	h.a
		.attrs({
			href,
			target: "_blank",
			rel: "noreferrer",
			class: "inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground",
		})
		.children(label, Icon(h, "ExternalLinkIcon", { size: 12 }))

/** One line of integration state ("Railway is not connected.") with an optional trailing action. */
export const IntegrationNotice = <M>(
	h: Html.H<M>,
	options: Readonly<{ message: View.Content<M> | string; action?: View.Content<M> | undefined }>,
) =>
	Panel(h, { padded: true, className: "flex-row items-center justify-between gap-4" }).children(
		Typography(h, { size: "sm", tone: "muted" }).children(options.message),
		options.action,
	)

/** One account an authorization found, in a bordered row: its name on the left, its Connect on the right. */
export const AccountChoiceRow = <M>(h: Html.H<M>) =>
	HStack(h, {
		gap: "3",
		align: "center",
		justify: "between",
		wrap: true,
		className: "rounded-md border border-border p-3",
	})
