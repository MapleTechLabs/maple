// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloud page's finding detail (Effect UI), as the Foldkit page drew it. */
import type { CloudFindingDetail, CloudFindingDetailResponse } from "@maple/domain/http"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { AppRoute, hrefOf } from "../../../../route"
import { JsonBlock, prettyJson } from "../../../kit/AuditMarks"
import { PlaceholderRows } from "../Parts"
import {
	detailQueryOf,
	type FindingSearch,
	listHref,
	PROVIDER_LABEL,
	requestsLabel,
	sourceTitle,
	STATUS_LABEL,
} from "./derive"
import { CloudMessage as Message } from "./messages"
import { CloudSeverityBadge } from "./parts"
import { EXTERNAL } from "./view-setup"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { DetailTitle } from "../../../kit/DetailHeader"
import { LinkButton } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"

// One cloud finding: what the service said, the resource, when it was seen, the services whose
// telemetry carried the resource, and the way to it in its cloud's console.

type H = Html.H<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const backLink = (h: H) =>
	TextLink(h, { href: listHref(), tone: "muted", className: "inline-flex items-center gap-1" }).children(
		Icon(h, "ArrowLeftIcon", { size: 14 }),
		"All cloud findings",
	)

const missing = (h: H) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "CircleInfoIcon")),
			EmptyTitle(h).children("This finding is not here"),
			EmptyDescription(h).children(
				"It may have been resolved and pruned, or the link is incomplete. The list has every finding Maple keeps.",
			),
		),
		EmptyContent(h).children(backLink(h)),
	)

const affectedServices = (h: H, detail: CloudFindingDetail, isMatched: boolean) =>
	VStack(h, { gap: "2" }).children(
		Eyebrow(h, { variant: "mono" }, ["Affected services, last 24 hours"]),
		...(isMatched || detail.affectedServices.length === 0
			? []
			: [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Telemetry could not be fully read just now, so this list may be incomplete.",
					),
				]),
		detail.affectedServices.length === 0
			? Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
					isMatched
						? `No service sent telemetry naming ${detail.resourceId} in its resource attributes.`
						: "Telemetry could not be read just now. Reload to try again.",
				)
			: DividedList(h, { as: "ul", bordered: true })
					.attr("aria-label", "Affected services")
					.children(
						...Arr.map(detail.affectedServices, (service) =>
							HStack(h, {
								as: "li",
								gap: "3",
								align: "center",
								justify: "between",
								className: "px-3 py-2",
							}).children(
								TextLink(h, {
									href: hrefOf(
										AppRoute.Service({ serviceName: service.service, search: {} }),
									),
								}).children(service.service),
								Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
									requestsLabel(service.requests),
								),
							),
						),
					),
	)

const findingPanel = (h: H, detail: CloudFindingDetail, clock: Clock, isMatched: boolean) => {
	const at = (value: number) => Timestamp(h, { value, ...clock, withYear: true, className: "tabular-nums" })
	const isGcp = detail.provider === "gcp"
	return Panel(h, { className: "p-5" }).children(
		VStack(h, { gap: "5" }).children(
			HStack(h, { gap: "4", justify: "between", align: "start", wrap: true }).children(
				DetailTitle(h, {
					kind: [
						CloudSeverityBadge(h, detail.severity),
						sourceTitle(detail.source),
						STATUS_LABEL[detail.status],
					],
					title: [detail.title],
				}),
				LinkButton(h, { href: detail.consoleUrl, variant: "outline", size: "sm" }, [
					isGcp ? "Open in Google Cloud console" : "Open in AWS console",
					Icon(h, "ExternalLinkIcon", { size: 12 }),
				]).attrs(EXTERNAL),
			),
			...(detail.description === null
				? []
				: [
						Typography(h, { size: "sm", as: "p", className: "max-w-3xl font-prose" }).children(
							detail.description,
						),
					]),
			KeyValueList(h, { layout: "grid" }).children(
				KeyValue(h, { label: "Resource", wrap: true, mono: true }, [detail.resourceId]),
				...(detail.resourceName === null
					? []
					: [KeyValue(h, { label: "Resource name", wrap: true }, [detail.resourceName])]),
				KeyValue(h, { label: "Resource type", wrap: true, mono: true }, [detail.resourceType]),
				KeyValue(h, { label: "Finding type", wrap: true, mono: true }, [detail.type]),
				KeyValue(h, { label: "Cloud", wrap: true }, [PROVIDER_LABEL[detail.provider]]),
				KeyValue(h, { label: isGcp ? "Project" : "Account", wrap: true, mono: true }, [
					detail.accountId,
				]),
				KeyValue(h, { label: isGcp ? "Location" : "Region", wrap: true, mono: true }, [
					detail.region,
				]),
				KeyValue(h, { label: "Occurrences", wrap: true }, [String(detail.occurrences)]),
				KeyValue(h, { label: "First seen", wrap: true }, [at(detail.firstSeenAt)]),
				KeyValue(h, { label: "Last seen", wrap: true }, [at(detail.lastSeenAt)]),
				KeyValue(h, { label: "Synced", wrap: true }, [at(detail.syncedAt)]),
			),
			affectedServices(h, detail, isMatched),
			...(detail.detail === null
				? []
				: [
						VStack(h, { gap: "1.5" }).children(
							Eyebrow(h, { variant: "mono" }, [`${sourceTitle(detail.source)} finding`]),
							JsonBlock(h, prettyJson(detail.detail)),
						),
					]),
		),
	)
}

export const detailBody = (
	h: H,
	findingSearch: FindingSearch,
	detail: AsyncResult.AsyncResult<CloudFindingDetailResponse, LoadFailure>,
	clock: Clock,
): ReadonlyArray<View.Content<Message>> => {
	if (detailQueryOf(findingSearch) === null) return [missing(h)]
	const failed = (failure: LoadFailure) =>
		failure.code === "cloud_finding_not_found"
			? missing(h)
			: ErrorState(h, { failure, title: "Couldn't load the finding", onRetry: Message.ClickedRetry() })
	return [
		AsyncResult.matchWithError(detail, {
			onInitial: () => PlaceholderRows(h, 8),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: ({ value }) => findingPanel(h, value.finding, clock, value.telemetryMatched),
		}),
	]
}
