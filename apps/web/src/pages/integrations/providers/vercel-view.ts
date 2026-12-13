// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Vercel's card view, as `view-vercel`: not connected, or the connection itself (what Maple
 * receives, from which projects, with which token), and the disconnect confirmation. Traffic numbers
 * live on `/infra/vercel`; the configure dialog is `vercel-configure-view`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { VercelIntegrationStatus } from "@maple/domain/http"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import {
	type VercelIssue,
	vercelIssues,
} from "../../infra-integrations/model/vercel/integration/vercel-model"
import { drainNamesOf } from "../../infra-integrations/model/vercel/integration/view-vercel"
import { providerBrand } from "../../../kit/providers"
import {
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyFooter,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { IntegrationStatusCard } from "../detail/IntegrationCard"
import type { ProviderCardProps } from "../detail/provider-card"
import { VercelConfigureDialogs } from "./vercel-configure-view"
import { VercelCardMessage as Msg, type VercelCardModel } from "./vercel-model"
import { AccessSection, Manage, onClickUnless, ProjectsSection, ReceivesSection } from "./vercel-sections"

type H = Html.H<Msg>
type Props = ProviderCardProps
type Status = VercelIntegrationStatus

const BRAND = providerBrand("vercel")

const FEATURES = [
	{
		label: "Requests",
		title: "Traffic, errors and cache",
		description: "Every request, function and edge log, with status, path and cache result per project.",
	},
	{
		label: "AI Gateway",
		title: "Spend by model and project",
		description: "Each gateway request with its model, tokens, cost and latency, also in Agent Sessions.",
	},
	{
		label: "Deployments",
		title: "Next to your traces",
		description: "Production deployments per project, and deployment traces from @vercel/otel.",
	},
]

const NotConnected = (h: H, props: Props) =>
	IntegrationEmpty(h).children(
		IntegrationEmptyFeatures(h, FEATURES),
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, BRAND),
			IntegrationEmptyHint(h, [
				"Paste a Vercel token. Maple creates a logs, a traces and an AI Gateway drain on the team you pick.",
			]),
			Manage(h, props, (isDisabled) =>
				onClickUnless(
					Button(h, { isDisabled }, [Icon(h, "VercelIcon"), "Connect Vercel"]),
					isDisabled,
					Msg.ClickedConfigure({ target: "connect" }),
				),
			),
			IntegrationEmptyFooter(h, [
				"Needs Vercel Pro or Enterprise · Vercel bills drains by volume · sampling lowers it",
			]),
		),
	)

const IssueAlert = (h: H, props: Props, model: VercelCardModel, issue: VercelIssue) =>
	Alert(h, { variant: issue.tone }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children(issue.title),
		AlertDescription(h).children(
			h.span.children(issue.description),
			issue.vercelError !== null &&
				h.span
					.class("font-mono text-2xs [overflow-wrap:anywhere]")
					.children("Vercel: ", issue.vercelError),
		),
		AlertAction(h).children(
			Manage(h, props, (isDisabled) =>
				issue.fix === "token"
					? onClickUnless(
							Button(h, { size: "sm", isDisabled }, ["Paste a new token"]),
							isDisabled,
							Msg.ClickedConfigure({ target: "token" }),
						)
					: onClickUnless(
							Button(
								h,
								{ size: "sm", variant: "outline", isLoading: model.isReapplying, isDisabled },
								["Re-apply drains"],
							),
							isDisabled,
							Msg.ClickedReapply(),
						),
			),
		),
	)

/** `ConfirmDialog` before disconnecting: what goes on Vercel at once, and what stays in Maple. */
const DisconnectConfirm = (h: H, props: Props, status: Status) => {
	const names = drainNamesOf(status)
	const team = status.team?.name ?? "the team"
	const mono = (text: string) => Typography(h, { tone: "foreground", mono: true }).children(text)
	const drains = [
		"the ",
		...Arr.flatMap(names, (name, index) => [
			...(index === 0 ? [] : [index === Num.decrement(names.length) ? " and " : ", "]),
			mono(name),
		]),
		names.length > 1 ? " drains" : " drain",
	]
	const fact = (term: string, detail: ReadonlyArray<View.Content<Msg> | string>) =>
		h.div.children(
			h.dt.class("font-medium").children(term),
			h.dd.class("text-pretty text-muted-foreground").children(...detail),
		)
	return ConfirmDialog(h, {
		id: "integration-disconnect",
		open: props.disconnect.open,
		onClose: Msg.ClosedDisconnect(),
		title: "Disconnect Vercel?",
		confirmLabel: "Disconnect",
		isPending: props.disconnect.isPending,
		onConfirm: Msg.ConfirmedDisconnect(),
		children: [
			h.dl
				.class(vstackClass({ gap: "3", className: "pb-3 text-sm" }))
				.children(
					fact("On Vercel, right away", ["Deletes ", ...drains, " on ", team, "."]),
					fact("In Maple", [
						"Removes the token. Data the drains already sent to Maple stays until retention ends.",
					]),
				),
		],
	})
}

const Connected = (h: H, props: Props, model: VercelCardModel, status: Status, nowMs: number) => {
	const issues = vercelIssues(status)
	return VStack(h, { gap: "8" }).children(
		issues.length > 0 &&
			VStack(h, { gap: "3" }).children(
				...Arr.map(issues, (issue) => IssueAlert(h, props, model, issue)),
			),
		ReceivesSection(h, props, status),
		ProjectsSection(h, props, status, nowMs),
		AccessSection(h, props, status, nowMs),
		DisconnectConfirm(h, props, status),
	)
}

/** The card, and the configuration dialog it opens, under one `display: contents` root. */
export const vercelCardView = (
	h: H,
	props: Props,
	model: VercelCardModel,
	status: Keyed<Status, LoadFailure>,
	nowMs: number,
) =>
	h.div.class("contents").children(
		IntegrationStatusCard(h, status, {
			failureTitle: "Couldn't load the Vercel integration",
			onRetry: Msg.ClickedRetry(),
			render: (loaded) =>
				loaded.connected ? Connected(h, props, model, loaded, nowMs) : NotConnected(h, props),
			loading: () => Skeleton(h, { className: "h-40 w-full rounded-md" }),
		}),
		VercelConfigureDialogs(h, model, status),
	)
