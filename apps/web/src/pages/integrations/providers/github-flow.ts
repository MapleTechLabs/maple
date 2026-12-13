// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * GitHub in `/sources/new`'s flow (Effect UI), as `integrations/flow-github` and `view-flow-github`:
 * install the app, choose what Maple does with it, then Go live. Repositories are picked on GitHub.
 */
import type { Html } from "effect/ui/html"
import type { GithubIntegrationStatus, GithubRepoSummary } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { OutlinedBox } from "../../../kit/ConnectFlowParts"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import { catalogEntry } from "../model/catalog"
import {
	connectionTabItem,
	FlowColumns,
	FlowRail,
	FoundChips,
	StatusRow,
	StepCard,
} from "../../../kit/ConnectFlow"
import type { FlowSpec, LiveHealth } from "../../sources/connect/flow"
import type { ProviderCardProps } from "../detail/provider-card"
import {
	ciTracesOf,
	GithubCardMessage as Msg,
	type GithubCardModel,
	reviewCandidatesOf,
	reviewPicksOf,
} from "./github-model"
import { Deactivated, installationPickerParts, ReconnectButton, reviewLockOf } from "./github-view"

type H = Html.H<Msg>

export type { H as GithubFlowH }
export type GithubFlowInputs = Readonly<{
	props: ProviderCardProps
	model: GithubCardModel
	status: GithubIntegrationStatus | null
}>

export const activeRepos = (status: GithubIntegrationStatus): ReadonlyArray<GithubRepoSummary> =>
	Arr.filter(status.repositories, (repo) => repo.status === "active")

/** Where the app is installed: "Installed on acme". */
const reachOf = (status: GithubIntegrationStatus): string =>
	status.accountLogin !== null && status.accountLogin !== ""
		? `Installed on ${status.accountLogin}`
		: "GitHub App installed"

const selectionOf = (props: ProviderCardProps) => props.picker?.selection ?? null
const selectingOf = (props: ProviderCardProps) => props.picker?.selecting ?? null

const liveOf = (status: GithubIntegrationStatus | null): LiveHealth => {
	if (status === null) return "pending"
	if (status.repositoryDiscovery?._tag === "Pending") return "pending"
	if (status.repositoryDiscovery?._tag === "Failed") return "attention"
	if (status.state === "suspended" || status.state === "disconnected") return "attention"
	if (!status.connected) return "pending"
	const repos = activeRepos(status)
	return repos.length === 0 || Arr.some(repos, (repo) => repo.syncStatus === "error")
		? "attention"
		: Arr.every(repos, (repo) => repo.syncStatus === "ready")
			? "healthy"
			: "pending"
}

/** The review picker saves only through its button, so the hint says so while ticks are unsaved. */
const chooseHintOf = (
	props: ProviderCardProps,
	model: GithubCardModel,
	status: GithubIntegrationStatus | null,
): string => {
	const picks =
		status !== null && reviewLockOf(props) === undefined && reviewCandidatesOf(status).length > 0
			? reviewPicksOf(model, status).length
			: 0
	return picks > 0
		? `Press Review ${countLabel(picks, "repository", "repositories")} to save your picks. Other switches save as you flip them.`
		: "Switches save as you flip them."
}

export const githubFlowSpec = ({ props, model, status }: GithubFlowInputs): FlowSpec => {
	const connected =
		selectionOf(props) === null && status !== null && status.connected ? reachOf(status) : null
	const repos = status === null ? 0 : activeRepos(status).length
	const live = liveOf(status)
	const discovery = status?.repositoryDiscovery
	return {
		stages: ["connect", "choose", "live"],
		connected,
		// Both features are optional, so any choice is a valid one.
		chosen: status === null ? null : ciTracesOf(model, status) ? "CI traces on" : "CI traces off",
		live,
		hint: {
			connect:
				selectionOf(props) !== null
					? "Choose an account to finish connecting."
					: discovery?._tag === "Pending"
						? "Discovering repositories."
						: discovery?._tag === "Failed"
							? discovery.message
							: connected !== null
								? `${countLabel(repos, "repository", "repositories")} granted`
								: props.isAttemptOut
									? "Waiting for GitHub to send you back."
									: "Connect GitHub to continue.",
			choose: chooseHintOf(props, model, status),
			live:
				discovery?._tag === "Pending"
					? "Discovering repositories. Checks keep running if you leave."
					: discovery?._tag === "Failed"
						? discovery.message
						: live === "healthy"
							? "GitHub is live."
							: status !== null && !status.connected
								? "Access lost. Reconnect GitHub to resume."
								: "Saved. Checks keep running if you leave.",
		},
	}
}

const DOCS_HREF = catalogEntry("github").docsUrl
const ACCOUNT_TYPE = { organization: "Organization", user: "Personal account" } as const

const ReadsRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "What Maple reads",
		items: [
			{
				icon: "RocketIcon",
				title: "Deploy markers",
				detail: "Metric shifts line up with the deploys that caused them",
			},
			{
				icon: "BranchForkIcon",
				title: "Commit context",
				detail: "Commit SHAs on traces resolve to message, author and a GitHub link",
			},
			{
				icon: "PullRequestIcon",
				title: "Pull request reviews",
				detail: "Maple comments on pull requests with what changed in production",
			},
			{
				icon: "SquareTerminalIcon",
				title: "CI traces and logs",
				detail: "Each GitHub Actions run becomes a trace",
			},
		],
		trust: "Maple never pushes code. Uninstall the app from GitHub settings at any time; commit history already synced stays in Maple.",
		timeNote: "Takes about 1 minute",
		docs: DOCS_HREF === undefined ? null : { label: "GitHub setup docs", href: DOCS_HREF },
	})

export const ShowsUpRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			{
				icon: "ChartLineIcon",
				title: "Service charts",
				detail: "Deploys to the tracked branch as markers",
			},
			{ icon: "LayersIcon", title: "Traces", detail: "Spans with a commit SHA link to GitHub" },
			{ icon: "PullRequestIcon", title: "Code review", detail: "Rules, models and analytics" },
			connectionTabItem("switches, tracked branches, Disconnect"),
		],
		timeNote: "Large repos take a few minutes to backfill",
		docs: DOCS_HREF === undefined ? null : { label: "Docs", href: DOCS_HREF },
	})

export const InstallButton = (
	h: H,
	props: ProviderCardProps,
	label: string,
	variant?: "outline",
	onClick: Msg = Msg.ClickedConnect(),
) =>
	Button(
		h,
		{
			size: variant === undefined ? undefined : "sm",
			variant,
			className: "w-fit",
			isDisabled: props.isStarting || selectingOf(props) !== null,
			isLoading: props.isStarting,
		},
		variant === undefined ? [Icon(h, "GithubIcon"), label] : [label],
	).on("click", onClick)

const Muted = (h: H, text: string) => Typography(h, { size: "sm", tone: "muted", as: "p" }).children(text)

/** The installation: where it lives, how much it can read, and the way to change it on GitHub. */
const Installation = (h: H, props: ProviderCardProps, status: GithubIntegrationStatus) => {
	const repos = activeRepos(status)
	return VStack(h, { gap: "3" }).children(
		OutlinedBox(h, { direction: "row", gap: "3", align: "center", wrap: true, padded: true }).children(
			Icon(h, "GithubIcon", { size: 18, className: "shrink-0" }),
			VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
				HStack(h, {
					gap: "2",
					align: "center",
					as: "span",
					className: typographyClass({ size: "sm", weight: "medium" }),
				}).children(
					status.accountLogin ?? "GitHub App",
					status.accountType === null
						? null
						: Badge(h, { variant: "outline", size: "sm" }).children(
								ACCOUNT_TYPE[status.accountType],
							),
				),
				Typography(h, { size: "xs", tone: "muted" }).children(
					status.repositorySelection === "selected" ? "Selected repositories" : "All repositories",
					", ",
					`${repos.length} granted`,
				),
			),
			InstallButton(h, props, "Change repos on GitHub", "outline", Msg.ClickedInstallApp()),
		),
		repos.length === 0
			? null
			: FoundChips(
					h,
					Arr.map(repos, (repo) => ({ label: repo.fullName })),
				),
	)
}

export const ConnectStep = (h: H, { props, status }: GithubFlowInputs) => {
	const isConnected = status !== null && status.connected
	const isDeactivated = status !== null && (status.state === "suspended" || status.state === "disconnected")
	const isWaiting = props.isAttemptOut && !isConnected
	const selection = selectionOf(props)
	const discovery = status?.repositoryDiscovery
	const isDiscovering = discovery?._tag === "Pending"
	return FlowColumns(
		h,
		[
			isDeactivated && selection === null && !isDiscovering && discovery?._tag !== "Failed"
				? Deactivated(h, props, status)
				: StepCard(
						h,
						{ icon: "GithubIcon", title: "Connect the Maple GitHub App" },
						selection !== null
							? installationPickerParts(h, props, selection, status)
							: isDiscovering
								? [
										Muted(
											h,
											"Maple is reading the repositories granted to this installation.",
										),
									]
								: isConnected
									? [Installation(h, props, status)]
									: discovery?._tag === "Failed"
										? [Muted(h, "Reconnect to retry repository discovery.")]
										: [
												Muted(
													h,
													"GitHub opens in a new window. Approve Maple, then pick an account where the app is installed, or install it and choose All repositories or Selected repositories. Maple reads code metadata, deployments and checks, and writes pull request comments.",
												),
												InstallButton(h, props, "Connect GitHub"),
											],
					),
			selection !== null
				? StatusRow(h, { tone: "idle", text: "Choose an account to finish connecting." })
				: isDiscovering
					? StatusRow(h, { tone: "working", text: "Discovering repositories…" })
					: discovery?._tag === "Failed"
						? StatusRow(h, { tone: "error", text: discovery.message })
						: isWaiting
							? StatusRow(h, { tone: "working", text: "Waiting for GitHub to send you back…" })
							: isConnected
								? StatusRow(h, {
										tone: "ok",
										text: `${reachOf(status)} with ${countLabel(activeRepos(status).length, "repository", "repositories")}.`,
									})
								: isDeactivated
									? StatusRow(h, {
											tone: "error",
											text: "The app lost access on GitHub. Reconnect to pick up where sync stopped.",
										})
									: StatusRow(h, {
											tone: "idle",
											text: "Not connected yet. This step completes on its own when GitHub sends you back.",
										}),
			discovery?._tag === "Failed" && selection === null ? ReconnectButton(h, props) : null,
		],
		ReadsRail(h),
	)
}
