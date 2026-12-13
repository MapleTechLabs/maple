// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloud page's setup states and notices (Effect UI), as the Foldkit page drew them. */
import { CLOUD_FINDING_SOURCE_SPECS, type CloudFindingSource } from "@maple/domain/cloud-security"
import { Number as Num, Array as Arr } from "effect"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { AppRoute, hrefOf } from "../../../route"
import { type ServiceNotice, type Setup, sourceTitle } from "./derive"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"

// What the Cloud tab says before it has findings to list: no cloud connected, a cloud's security
// collection not asked for or not granted yet, services off or refused somewhere, and all clear.

const AWS_CONNECT_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "aws" } }))
const AWS_MANAGE_HREF = hrefOf(AppRoute.Integrations({ search: { integration: "aws" } }))
const GCP_CONNECT_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } }))
const GCP_MANAGE_HREF = hrefOf(AppRoute.Integrations({ search: { integration: "gcp" } }))

const AWS_SOURCES_SENTENCE = "GuardDuty, Security Hub, Inspector and IAM Access Analyzer"

const setupEmpty = <M>(
	h: Html.H<M>,
	options: Readonly<{
		icon: "AwsIcon" | "GoogleCloudIcon" | "ShieldCheckIcon"
		title: string
		description: string
		actions: ReadonlyArray<View.Content<M>>
	}>,
) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, options.icon)),
			EmptyTitle(h).children(options.title),
			EmptyDescription(h).children(options.description),
		),
		EmptyContent(h).children(
			HStack(h, { gap: "2", justify: "center", wrap: true }).children(...options.actions),
		),
	)

const awsConnect = <M>(h: Html.H<M>) =>
	LinkButton(h, { href: AWS_CONNECT_HREF, size: "sm" }, [Icon(h, "AwsIcon"), "Connect AWS"])

const gcpConnect = <M>(h: Html.H<M>, variant: "default" | "outline") =>
	LinkButton(h, { href: GCP_CONNECT_HREF, size: "sm", variant }, [
		Icon(h, "GoogleCloudIcon"),
		"Connect Google Cloud",
	])

const awsSetup = <M>(h: Html.H<M>, setup: "NotRequested" | "AwaitingGrant") =>
	setup === "NotRequested"
		? setupEmpty(h, {
				icon: "AwsIcon",
				title: "Turn on the Security scan module",
				description: `Your AWS connection does not read security findings yet. Add the Security scan module to it, then deploy the updated stack so the role may read ${AWS_SOURCES_SENTENCE}.`,
				actions: [
					LinkButton(h, { href: AWS_MANAGE_HREF, size: "sm", variant: "outline" }, [
						"Open the AWS connection",
					]),
				],
			})
		: setupEmpty(h, {
				icon: "AwsIcon",
				title: "Update the AWS stack to finish",
				description:
					"The connection asks for the Security scan module, but the role in your account does not grant it yet. Deploy the updated stack; findings appear within the hour after the next check.",
				actions: [
					LinkButton(h, { href: AWS_MANAGE_HREF, size: "sm", variant: "outline" }, [
						"Get the updated stack",
					]),
				],
			})

const gcpSetup = <M>(h: Html.H<M>, setup: "NotRequested" | "AwaitingGrant") =>
	setup === "NotRequested"
		? setupEmpty(h, {
				icon: "GoogleCloudIcon",
				title: "Turn on Security findings for Google Cloud",
				description:
					"Your Google Cloud connector does not read Security Command Center findings yet. Turn on Security findings on it, then run its setup again so Maple may read them.",
				actions: [
					LinkButton(h, { href: GCP_MANAGE_HREF, size: "sm", variant: "outline" }, [
						"Open the Google Cloud connector",
					]),
				],
			})
		: setupEmpty(h, {
				icon: "GoogleCloudIcon",
				title: "Run the Google Cloud setup again to finish",
				description:
					"The connector asks for Security findings, but its setup has not been run since. Run the updated setup script or console steps; findings appear after the next check.",
				actions: [
					LinkButton(h, { href: GCP_MANAGE_HREF, size: "sm", variant: "outline" }, [
						"Get the updated setup",
					]),
				],
			})

/** What the org does next when no cloud's findings can be listed yet: one card per connected cloud. */
export const setupState = <M>(h: Html.H<M>, setup: Setup) => {
	if (setup.aws === undefined && setup.gcp === undefined)
		return setupEmpty(h, {
			icon: "ShieldCheckIcon",
			title: "Connect a cloud to see its security findings",
			description: `Maple reads ${AWS_SOURCES_SENTENCE} findings from AWS, and Security Command Center findings from Google Cloud, and shows which of your services each one touches. Choose the Security scan module on AWS, or Security findings on Google Cloud, when you connect.`,
			actions: [awsConnect(h), gcpConnect(h, "outline")],
		})
	const cards = [
		...(setup.aws === undefined || setup.aws === "Ready" ? [] : [awsSetup(h, setup.aws)]),
		...(setup.gcp === undefined || setup.gcp === "Ready" ? [] : [gcpSetup(h, setup.gcp)]),
	]
	return VStack(h, { gap: "4" }).children(...cards)
}

/**
 * A cloud whose security collection is asked for but not granted while another cloud's findings
 * list: a callout above the list, since the list alone would read as complete.
 */
export const pendingSetupNotices = <M>(h: Html.H<M>, setup: Setup): ReadonlyArray<View.Content<M>> => [
	...(setup.aws === "AwaitingGrant"
		? [
				Alert(h, { variant: "default", size: "sm" }).children(
					Icon(h, "CircleInfoIcon"),
					AlertTitle(h).children("Update the AWS stack to read its findings"),
					AlertDescription(h).children(
						"The AWS connection asks for the Security scan module, but its role does not grant it yet. ",
						TextLink(h, { href: AWS_MANAGE_HREF }).children("Get the updated stack"),
					),
				),
			]
		: []),
	...(setup.gcp === "AwaitingGrant"
		? [
				Alert(h, { variant: "default", size: "sm" }).children(
					Icon(h, "CircleInfoIcon"),
					AlertTitle(h).children("Run the Google Cloud setup again to read its findings"),
					AlertDescription(h).children(
						"The Google Cloud connector asks for Security findings, but its setup has not been run since. ",
						TextLink(h, { href: GCP_MANAGE_HREF }).children("Get the updated setup"),
					),
				),
			]
		: []),
]

/** A link that opens the cloud's own console in a new tab. */
export const EXTERNAL = { target: "_blank", rel: "noopener noreferrer" } as const

const placesText = (places: ReadonlyArray<string>): string =>
	places.length <= 3
		? Arr.join(places, ", ")
		: `${Arr.join(Arr.take(places, 3), ", ")} and ${Num.subtract(places.length, 3)} more`

/** One service that is off, refused or failing somewhere, as a callout with its way out. */
const noticeAlert = <M>(h: Html.H<M>, notice: ServiceNotice) => {
	const spec = CLOUD_FINDING_SOURCE_SPECS[notice.source]
	const isGcp = notice.provider === "gcp"
	// AWS services answer per region; Security Command Center per scope.
	const where = `${isGcp ? "for" : "in"} ${placesText(notice.places)}`
	switch (notice.state) {
		case "not_enabled":
			return Alert(h, { variant: "default", size: "sm" }).children(
				Icon(h, "CircleInfoIcon"),
				AlertTitle(h).children(
					isGcp ? `${spec.title} is not activated ${where}` : `${spec.title} is off ${where}`,
				),
				AlertDescription(h).children(
					`${spec.summary} `,
					TextLink(h, { href: spec.enableUrl })
						.attrs(EXTERNAL)
						.children(isGcp ? `Activate ${spec.title}` : `Turn on ${spec.title}`),
				),
			)
		case "denied":
			return Alert(h, { variant: "warn", size: "sm" }).children(
				Icon(h, "LockIcon"),
				AlertTitle(h).children(
					isGcp
						? `The connector may not read ${spec.title} ${where}`
						: `The role may not read ${spec.title} ${where}`,
				),
				AlertDescription(h).children(
					...(notice.lastError === null ? [] : [`${notice.lastError} `]),
					isGcp
						? TextLink(h, { href: GCP_MANAGE_HREF }).children("Run the Google Cloud setup again")
						: TextLink(h, { href: AWS_MANAGE_HREF }).children("Update the AWS stack"),
				),
			)
		case "failing":
			return Alert(h, { variant: "crit", size: "sm" }).children(
				Icon(h, "CircleWarningIcon"),
				AlertTitle(h).children(`Reading ${spec.title} failed ${where}`),
				AlertDescription(h).children(
					notice.lastError ?? "No error was reported. Maple retries on the next poll.",
				),
			)
	}
}

export const serviceNotices = <M>(
	h: Html.H<M>,
	notices: ReadonlyArray<ServiceNotice>,
): ReadonlyArray<View.Content<M>> =>
	notices.length === 0
		? []
		: [
				VStack(h, { gap: "2" })
					.attr("aria-label", "Security services that need attention")
					.children(...Arr.map(notices, (notice) => noticeAlert(h, notice))),
			]

/** Granted, but no service has been read yet: the quiet is not a result yet. */
export const awaitingFirstRead = <M>(h: Html.H<M>) =>
	Empty(h, "py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "HistoryIcon")),
			EmptyTitle(h).children("Waiting for the first read"),
			EmptyDescription(h).children(
				"Maple reads your clouds' security services every five minutes. Findings show here once the first read is done.",
			),
		),
	)

/**
 * No active finding: what was checked, so the quiet reads as a result. With a service that could
 * not be read, it says the quiet covers only the ones that answered.
 */
export const allClear = <M>(h: Html.H<M>, isPartial: boolean, sources: ReadonlyArray<CloudFindingSource>) =>
	Empty(h, "py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(
				Icon(h, isPartial ? "CircleInfoIcon" : "ShieldCheckIcon"),
			),
			EmptyTitle(h).children(
				isPartial ? "No active findings from the services that answered" : "No active findings",
			),
			EmptyDescription(h).children(
				isPartial
					? "The services above could not be read, so findings they hold are not listed yet."
					: sources.length === 1
						? `${Arr.join(Arr.map(sources, sourceTitle), "")} reports no active finding.`
						: `None of ${Arr.join(Arr.map(sources, sourceTitle), ", ")} reports an active finding where they are on.`,
			),
		),
	)
