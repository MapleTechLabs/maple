// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Cloudflare pages' ingest states (Effect UI), as the Foldkit `cloudflare/ingest`: the banner
 * while data is still arriving, the empty state before any did, and the missing-scopes notice.
 */
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Spinner } from "@maple/views/kit/Spinner"
import {
	type CloudflareIngestPhase,
	describeCloudflareIngestPhase,
} from "../../../../page/infra-integrations/cloudflare/ingest-phase"
import { IntegrationLinkActions, IntegrationNotConnected } from "../../../kit/InfraIntegrationParts"

const isWorking = (phase: CloudflareIngestPhase): boolean =>
	phase.kind === "discovering" || phase.kind === "collecting" || phase.kind === "backfilling"

/** Nothing once everything is live. */
export const IngestBanner = <M>(h: Html.H<M>, phase: CloudflareIngestPhase) => {
	if (phase.kind === "live") return null
	const { title, description, tone } = describeCloudflareIngestPhase(phase)
	return Alert(h, { variant: tone }).children(
		isWorking(phase)
			? Spinner(h, undefined, 16)
			: Icon(h, tone === "warn" ? "CircleWarningIcon" : "CircleInfoIcon", { size: 16 }),
		AlertTitle(h).children(title),
		AlertDescription(h).children(description),
	)
}

export const IngestEmpty = <M>(h: Html.H<M>, phase: CloudflareIngestPhase) => {
	const { title, description } = describeCloudflareIngestPhase(phase)
	return Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(
				isWorking(phase) ? Spinner(h, undefined, 16) : Icon(h, "CloudflareBrandIcon", { size: 16 }),
			),
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(description),
		),
		phase.kind === "stalled"
			? EmptyContent(h).children(
					IntegrationLinkActions(h, {
						integration: "cloudflare",
						actionLabel: "Check the connection",
						actionVariant: "outline",
						docsPage: "cloudflare",
					}),
				)
			: null,
	)
}

/** Connected without the analytics scopes: reconnecting re-grants them. */
export const NeedsPermissions = <M>(h: Html.H<M>) =>
	IntegrationNotConnected(h, {
		icon: Icon(h, "CloudflareBrandIcon", { size: 16 }),
		title: "Update Cloudflare permissions",
		description:
			"Your Cloudflare connection is missing the analytics read scopes. Reconnect to grant them and analytics polling will start automatically.",
		integration: "cloudflare",
		actionLabel: "Reconnect Cloudflare",
		docsPage: "cloudflare",
	})
