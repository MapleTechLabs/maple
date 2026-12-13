// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * GitHub's card, as `page/integrations/view-github`: the account picker, the connected account with
 * its feature switches and repositories, the deactivated and suspended notices, and the skeleton.
 */
import type { Html } from "effect/ui/html"
import { GITHUB_AUDIT_CATEGORIES } from "@maple/domain/github-audit"
import type { GithubInstallationSelection, GithubIntegrationStatus } from "@maple/domain/http"
import { INTEGRATION_FEATURES, type IntegrationFeatureSpec } from "@maple/domain/integration-features"
import { countLabel } from "@maple/ui/lib/format"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia } from "@maple/views/kit/Item"
import { Panel } from "@maple/views/kit/Panel"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import * as Policy from "@maple/domain/policy"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { Label } from "@maple/views/kit/Label"
import { providerBrand } from "../../../kit/providers"
import { AppRoute, hrefOf } from "../../../route"
import { AccountChoiceRow, IntegrationNotice } from "../../../kit/ConnectFlowParts"
import { FeatureList, FeaturePanel, type FeatureRow } from "../../../kit/FeatureList"
import { IntegrationIconPlate } from "../../../kit/IntegrationEmpty"
import { SwitchRow } from "../../../kit/SwitchRow"
import { manageLockOf, type ProviderCardProps } from "../detail/provider-card"
import {
	auditCategoryOf,
	auditLogOf,
	ciTracesOf,
	GithubCardMessage as Msg,
	type GithubCardModel,
	reviewCandidatesOf,
	reviewPicksOf,
} from "./github-model"
import { RepositoriesPanels } from "./github-repos"

type H = Html.H<Msg>
type Props = ProviderCardProps

const ACCOUNT_TYPE = { organization: "Organization", user: "Personal account" } as const
const BRAND = providerBrand("github")

const muted = (h: H, text: string) => Typography(h, { size: "sm", tone: "muted", as: "p" }).children(text)

const pickerOf = (props: Props) => props.picker ?? { selection: null, selecting: null }

/** Starts GitHub authorization again, which finds installations made outside Maple too. */
export const ReconnectButton = (h: H, props: Props) =>
	Button(
		h,
		{
			variant: "outline",
			className: "w-fit",
			isDisabled: props.isStarting || pickerOf(props).selecting !== null,
			isLoading: props.isStarting,
		},
		["Reconnect GitHub"],
	).on("click", Msg.ClickedConnect())

const needsApprovalNote = (h: H, login: string) =>
	muted(
		h,
		`Maple could not confirm you are an owner of ${login}: GitHub did not share organization roles with the Maple app. An owner of ${login} can approve the app's pending permission request (organization Settings > GitHub Apps > Review request), then connect again.`,
	)

/** The picker's parts: the card holds them in a column, the connect flow's step card directly. */
export const installationPickerParts = (
	h: H,
	props: Props,
	selection: GithubInstallationSelection,
	status: GithubIntegrationStatus | null,
) => {
	const selecting = pickerOf(props).selecting
	const current = status?.accountLogin ?? null
	const replacesCurrent =
		current !== null && Arr.some(selection.installations, (choice) => choice.accountLogin !== current)
	return [
		muted(
			h,
			selection.installations.length > 0
				? "Choose the GitHub account to connect to this Maple organization."
				: "No GitHub account is ready to connect yet.",
		),
		replacesCurrent &&
			muted(
				h,
				status?.connected === true
					? `This Maple organization is connected to ${current}. Choosing a different account replaces it and removes ${current}'s synced repositories and commit history from Maple.`
					: `This Maple organization was connected to ${current} before it lost access. Choosing a different account replaces it and removes ${current}'s synced repositories and commit history from Maple.`,
			),
		VStack(h, { gap: "2" }).children(
			...Arr.map(selection.installations, (choice) =>
				AccountChoiceRow(h).children(
					VStack(h, { gap: "1", shrink: true }).children(
						Typography(h, { size: "sm", weight: "medium", truncate: true }).children(
							choice.accountLogin,
						),
						Typography(h, { size: "xs", tone: "muted" }).children(
							ACCOUNT_TYPE[choice.accountType],
							" · ",
							choice.repositorySelection === "selected"
								? "Selected repositories"
								: "All repositories",
						),
					),
					Button(h, { isDisabled: selecting !== null, isLoading: selecting === choice.id }, [
						"Connect",
					])
						.attr("aria-label", `Connect ${choice.accountLogin}`)
						.on("click", Msg.ClickedSelectInstallation({ installationId: choice.id })),
				),
			),
		),
		...Arr.map(selection.needsApproval, (login) => needsApprovalNote(h, login)),
		selection.unavailable > 0 &&
			muted(
				h,
				`${countLabel(selection.unavailable, "installation", "installations")} of the Maple app can't be connected here: another Maple organization already has it, you aren't an admin of its GitHub account, or GitHub didn't answer. Ask an admin of that account, or connect again later.`,
			),
		Button(
			h,
			{ variant: "outline", className: "w-fit", isDisabled: props.isStarting || selecting !== null },
			[Icon(h, "GithubIcon"), "Install on another GitHub account"],
		).on("click", Msg.ClickedInstallApp()),
	]
}

const InstallationPicker = (
	h: H,
	props: Props,
	selection: GithubInstallationSelection,
	status: GithubIntegrationStatus,
) => VStack(h, { gap: "3" }).children(...installationPickerParts(h, props, selection, status))

/** What the audit log collects, one switch per category, nested under its row on the card. */
const AuditCategoryList = (
	h: H,
	model: GithubCardModel,
	status: GithubIntegrationStatus,
	lockReason: string | undefined,
) =>
	DividedList(h, { as: "div", className: "mt-3 rounded-md" }).children(
		...Arr.map(GITHUB_AUDIT_CATEGORIES, (spec) =>
			SwitchRow(h, {
				id: `github-audit-${spec.id}`,
				className: "px-3 py-2",
				size: "sm",
				label: spec.title,
				description:
					"needsPermission" in spec
						? `${spec.summary} Needs ${spec.needsPermission}.`
						: spec.summary,
				isChecked: auditCategoryOf(model, status, spec.id),
				isDisabled: Arr.some(
					model.auditCategories,
					(entry) => entry.id === spec.id && entry.isSaving,
				),
				onToggle: Msg.ToggledAuditCategory({ id: spec.id }),
				lockReason,
			}),
		),
	)

/** Why the viewer cannot switch code review on; undefined when they may. */
export const reviewLockOf = (props: Pick<Props, "grants">): string | undefined =>
	Policy.can(props.grants, "code_review:configure")
		? undefined
		: Policy.denialFor("code_review:configure").message

const pullRequestsNote = (count: number) =>
	count === 0 ? "No pull requests this week" : `${countLabel(count, "pull request")} this week`

/** The connect flow's review picker: repositories without review, the busiest ticked, one save. */
const ReviewPicker = (h: H, props: Props, model: GithubCardModel, status: GithubIntegrationStatus) => {
	const candidates = reviewCandidatesOf(status)
	const picks = reviewPicksOf(model, status)
	const lockReason = reviewLockOf(props)
	return VStack(h, { gap: "3", className: "px-3 pb-3" }).children(
		DividedList(h, { as: "div", bordered: true, className: "rounded-md" }).children(
			...Arr.map(candidates, (repo) => {
				const id = `github-review-${repo.id}`
				return Label(h, { className: "flex items-center gap-2 px-3 py-2 text-sm font-normal" })
					.id(`${id}-label`)
					.key(repo.id)
					.children(
						...Checkbox(h, {
							id: `${id}-root`,
							inputId: id,
							isChecked: Arr.contains(picks, repo.id),
							isDisabled: model.isSavingReview || lockReason !== undefined,
							onToggle: Msg.ToggledReviewRepo({ repoId: repo.id }),
						}),
						Typography(h, { size: "sm", truncate: true, className: "min-w-0 flex-1" }).children(
							repo.fullName,
						),
						Typography(h, { size: "xs", tone: "muted" }).children(
							pullRequestsNote(repo.pullRequestsOpened7d),
						),
					)
			}),
		),
		HStack(h, { gap: "3", className: "items-center" }).children(
			Button(
				h,
				{
					size: "sm",
					isDisabled: picks.length === 0 || lockReason !== undefined,
					isLoading: model.isSavingReview,
				},
				[
					picks.length === 0
						? "Review pull requests"
						: `Review ${countLabel(picks.length, "repository", "repositories")}`,
				],
			).on("click", Msg.ClickedReviewRepos()),
			lockReason === undefined ? null : muted(h, lockReason),
		),
	)
}

/**
 * CI traces and the audit log switch here. PR review is per repository: the card links to where it
 * is switched, the connect flow's Choose data step picks repositories in place.
 */
export const Features = (
	h: H,
	props: Props,
	model: GithubCardModel,
	status: GithubIntegrationStatus,
	place: "card" | "flow" = "card",
) => {
	// Each position's id is pinned, so a reorder of the catalog fails to compile.
	const [ciTraces, auditLog, prReview]: readonly [
		IntegrationFeatureSpec<"ciTraces">,
		IntegrationFeatureSpec<"auditLog">,
		IntegrationFeatureSpec<"prReview">,
	] = INTEGRATION_FEATURES.github
	const lockReason = manageLockOf(props)
	const active = Arr.filter(status.repositories, (repo) => repo.status === "active")
	const collected = Arr.filter(GITHUB_AUDIT_CATEGORIES, (spec) =>
		auditCategoryOf(model, status, spec.id),
	).length
	const auditLogOn = auditLogOf(model, status)
	const reviewed = Arr.filter(active, (repo) => repo.prReviewEnabled).length
	const rows: ReadonlyArray<FeatureRow<Msg>> = [
		{
			spec: ciTraces,
			isChecked: ciTracesOf(model, status),
			isDisabled: model.isSavingCiTraces,
			onToggle: Msg.ToggledCiTraces(),
		},
		{
			spec: auditLog,
			isChecked: auditLogOn,
			isDisabled: model.isSavingAuditLog,
			onToggle: Msg.ToggledAuditLog(),
			...(place === "card" &&
				auditLogOn && {
					note: {
						_tag: "Info",
						text: `${collected} of ${GITHUB_AUDIT_CATEGORIES.length} categories`,
					},
					children: [AuditCategoryList(h, model, status, lockReason)],
				}),
		},
		place === "flow" && reviewCandidatesOf(status).length > 0
			? {
					spec: prReview,
					control: [],
					note: {
						_tag: "Info",
						text: `${reviewed} of ${countLabel(active.length, "repository", "repositories")}`,
					},
					children: [ReviewPicker(h, props, model, status)],
				}
			: {
					spec: prReview,
					link: { href: hrefOf(AppRoute.CodeReviewSettings()), label: "Choose repositories" },
					note: {
						_tag: "Info",
						text: `${reviewed} of ${countLabel(active.length, "repository", "repositories")}`,
					},
				},
	]
	return place === "card"
		? FeaturePanel(h, { idPrefix: "github", title: "What Maple does", rows, error: null, lockReason })
		: FeatureList(h, { idPrefix: "github", rows, lockReason })
}

const Connected = (h: H, props: Props, model: GithubCardModel, status: GithubIntegrationStatus) => {
	const busy = props.isStarting || props.disconnect.isPending
	const login = status.accountLogin
	return h.div.class("space-y-4").children(
		Item(h, { variant: "card", size: "lg", className: "justify-between" }).children(
			ItemMedia(h).children(StatusDot(h, { tone: "ok", size: "lg" })),
			ItemContent(h, "leading-tight").children(
				h.div.class("text-sm font-medium [overflow-wrap:anywhere]").children(
					"Connected",
					...(login !== null && login !== ""
						? [
								" ",
								"as",
								" ",
								TextLink(h, {
									href: `https://github.com/${login}`,
									tone: "inherit",
									className: "inline",
									weight: "semibold",
								})
									.attrs({ target: "_blank", rel: "noreferrer" })
									.children("@", login),
							]
						: []),
				),
				ItemDescription(h).children(
					status.accountType === null ? "GitHub App" : ACCOUNT_TYPE[status.accountType],
					" ",
					"· ",
					status.repositorySelection === "selected" ? "Selected repositories" : "All repositories",
				),
			),
			ItemActions(h, "gap-1.5").children(
				RefreshButton(h, { onRefresh: Msg.ClickedRefresh(), isPending: model.isRefreshing }),
				Button(h, { size: "sm", variant: "outline", isDisabled: busy, isLoading: props.isStarting }, [
					"Edit data",
				]).on("click", Msg.ClickedConnect()),
				Button(
					h,
					{
						size: "sm",
						variant: "outline",
						isDisabled: busy,
						isLoading: props.disconnect.isPending,
					},
					["Disconnect"],
				).on("click", Msg.ClickedDisconnect()),
			),
		),
		Features(h, props, model, status),
		...RepositoriesPanels(h, props, model, status),
	)
}

export const Loading = (h: H) =>
	h.div
		.class("space-y-4")
		.children(
			SkeletonBlock(h, { height: "16" }),
			Panel(h, { className: "overflow-hidden" }).children(
				Skeleton(h, { className: "h-11 w-full rounded-none" }),
				h.div
					.class("divide-y")
					.children(...Arr.map([0, 1, 2], () => Skeleton(h, { className: "m-3 h-9 rounded-md" }))),
			),
		)

/** A source page whose installation was removed: the way back is the connect flow. */
const NotConnected = (h: H) =>
	IntegrationNotice(h, {
		message: "GitHub is not connected.",
		action: LinkButton(
			h,
			{ size: "sm", href: hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } })) },
			["Reconnect"],
		),
	})

export const Deactivated = (h: H, props: Props, status: GithubIntegrationStatus) => {
	const suspended = status.state === "suspended"
	const account =
		status.accountLogin !== null && status.accountLogin !== ""
			? [
					" ",
					"for ",
					Typography(h, { tone: "foreground", weight: "medium" }).children(
						`@${status.accountLogin}`,
					),
				]
			: []
	const repoCount = status.repositories.length
	return VStack(h, {
		gap: "5",
		align: "center",
		className: "rounded-md border border-severity-warn-a4 bg-severity-warn-a1 px-6 py-10 text-center",
	}).children(
		IntegrationIconPlate(h, BRAND, {
			size: 26,
			plateClassName: "size-14 rounded-xl",
			overlay: HStack(h, {
				align: "center",
				justify: "center",
				inline: true,
				as: "span",
				className: "absolute -bottom-1.5 -right-1.5 rounded-full bg-card",
			}).children(Icon(h, "CircleWarningIcon", { size: 18, className: "text-severity-warn" })),
		}),
		VStack(h, { gap: "1.5", className: "max-w-md" }).children(
			Heading(h, { level: 3, variant: "section" }).children(
				suspended ? "GitHub integration suspended" : "GitHub integration deactivated",
			),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				...(suspended
					? [
							"GitHub suspended the Maple GitHub App",
							...account,
							", so syncing is paused. Reactivate it in GitHub, then reconnect to resume.",
						]
					: [
							"The Maple GitHub App was uninstalled (or its access was revoked) on GitHub",
							...account,
							", so syncing is paused. Reconnect to resume; nothing was deleted.",
						]),
			),
		),
		repoCount > 0 &&
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				countLabel(repoCount, "repository", "repositories"),
				" and their commit history are preserved.",
			),
		VStack(h, { gap: "2", align: "center" }).children(
			Button(h, { isLoading: props.isStarting }, [
				Icon(h, "ArrowRotateClockwiseIcon"),
				"Reconnect GitHub",
			]).on("click", Msg.ClickedConnect()),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"GitHub opens in a new window to reconnect the Maple app.",
			),
		),
	)
}

/** The card for the status the read answered. */
export const ByState = (h: H, props: Props, model: GithubCardModel, status: GithubIntegrationStatus) => {
	const selection = pickerOf(props).selection
	if (selection !== null) return InstallationPicker(h, props, selection, status)
	const discovery = status.repositoryDiscovery
	if (!status.connected && discovery?._tag === "Pending")
		return IntegrationNotice(h, { message: "Discovering repositories…" })
	if (!status.connected && discovery?._tag === "Failed")
		return IntegrationNotice(h, { message: discovery.message, action: ReconnectButton(h, props) })
	if (status.connected) return Connected(h, props, model, status)
	if (status.state === "disconnected" || status.state === "suspended") return Deactivated(h, props, status)
	return NotConnected(h)
}
