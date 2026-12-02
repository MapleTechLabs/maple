// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { GcpInfraNotice } from "../../../../page/infra-integrations/gcp/tabs"
import { AppRoute, hrefOf } from "../../../../route"
import { GcpMessage } from "../gcp-kit/GcpMessage"
import type { H } from "./def"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Spinner } from "@maple/views/kit/Spinner"

const integration = (h: H, label: string) =>
	AlertAction(h).children(
		LinkButton(
			h,
			{
				size: "sm",
				variant: "outline",
				href: hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } })),
			},
			[label],
		),
	)

/** What the connections say above the lists (Effect UI), as the Foldkit `gcp/list/view-notice`. */
export const GcpNotice = (h: H, notice: GcpInfraNotice) => {
	switch (notice.kind) {
		case "failing":
			return Alert(h, { variant: "warn" }).children(
				Icon(h, "CircleWarningIcon", { size: 16 }),
				AlertTitle(h).children("Maple can't read Google Cloud metrics"),
				AlertDescription(h).children(GcpMessage(h, notice.error)),
				integration(h, "Check the connection"),
			)
		case "incomplete":
			return Alert(h, { variant: "warn" }).children(
				Icon(h, "CircleWarningIcon", { size: 16 }),
				AlertTitle(h).children("Some Google Cloud metrics are missing"),
				AlertDescription(h).children(GcpMessage(h, notice.error)),
			)
		case "stalled":
			return Alert(h, { variant: "warn" }).children(
				Icon(h, "CircleWarningIcon", { size: 16 }),
				AlertTitle(h).children("Google Cloud metrics have stalled"),
				AlertDescription(h).children(
					"Maple has not read Cloud Monitoring for over 30 minutes. It retries on its own.",
				),
			)
		case "waiting":
			return Alert(h, { variant: "info", role: "status" }).children(
				Spinner(h, undefined, 16),
				AlertTitle(h).children("Collecting your first Google Cloud metrics"),
				AlertDescription(h).children(
					"Maple reads Cloud Monitoring every 5 minutes, about 5 minutes behind, so the first numbers land within about 10 minutes of the setup script. This page updates on its own.",
				),
			)
		case "off":
			return Alert(h, { role: "status" }).children(
				Icon(h, "CircleInfoIcon", { size: 16 }),
				AlertTitle(h).children("Google Cloud metrics are off"),
				AlertDescription(h).children(
					"These tables show what Maple collected before they were turned off. To collect again, turn on Metrics and resources under Configure in the Google Cloud integration, then run the setup script.",
				),
				integration(h, "Open the integration"),
			)
		case "quiet":
			return Alert(h, { variant: "info", role: "status" }).children(
				Icon(h, "CircleInfoIcon", { size: 16 }),
				AlertTitle(h).children("No Google Cloud metrics in this window"),
				AlertDescription(h).children("Widen the time range, or reload to include the latest read."),
			)
	}
}
