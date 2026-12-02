// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Pieces both Vercel pages draw (Effect UI), as `page/infra-integrations/vercel/sections`'
 * `drainNotice`.
 */
import type { Html } from "@effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { IntegrationLinkActions } from "../../../kit/InfraIntegrationParts"

export type DrainNoticeOptions = Readonly<{ lead: string; text: string; actionLabel: string }>

/** A drain the connection does not forward, or forwards alone: what it means, and the way to settings. */
export const DrainNotice = <M>(h: Html.H<M>, options: DrainNoticeOptions) =>
	HStack(h, {
		gap: "3",
		justify: "between",
		wrap: true,
		className: "rounded-md border bg-surface-faint px-4 py-2.5",
	}).children(
		Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
			Typography(h, { weight: "medium", tone: "foreground" }).children(`${options.lead} `),
			options.text,
		),
		IntegrationLinkActions(h, {
			integration: "vercel",
			actionLabel: options.actionLabel,
			actionVariant: "outline",
		}),
	)
