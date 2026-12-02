// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The repository scan pages' whole-page states (Effect UI): loading, not enabled, no GitHub. */
import type { RepoScanFindingKind } from "@maple/domain/repo-scan"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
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
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/ui/icon.helpers"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { AppRoute, hrefOf } from "../../../../route"
import { Placeholder } from "../Parts"

export const RepoScanLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "4" })
		.attrs({ "aria-busy": "true", "aria-label": "Loading" })
		.children(Placeholder(h, "h-40 w-full"), Placeholder(h, "h-80 w-full"))

const EmptyFrame = <M>(
	h: Html.H<M>,
	iconName: IconName,
	title: string,
	description: string,
	extra: ReadonlyArray<View.Content<M>> = [],
) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, iconName)),
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(description),
		),
		extra.length === 0 ? null : EmptyContent(h).children(...extra),
	)

export const Disabled = <M>(h: Html.H<M>, kind: RepoScanFindingKind) =>
	EmptyFrame(
		h,
		kind === "secret" ? "KeyIcon" : "FileCodeIcon",
		kind === "secret"
			? "Secret scanning is not enabled for this organization"
			: "Infrastructure as code scanning is not enabled for this organization",
		"Dependency scans of your connected repositories are on the Dependencies page.",
	)

const NOT_CONNECTED = {
	secret: {
		title: "Connect a repository to scan it for secrets",
		description:
			"Maple reads every commit of each repository's tracked branch for API keys, tokens and private keys, then only new commits on every push.",
		footnote:
			"Secret values are redacted inside the scanner and never stored. Read-only, code is never executed.",
	},
	misconfiguration: {
		title: "Connect a repository to check its infrastructure code",
		description:
			"Maple checks the Terraform, CloudFormation, Kubernetes manifests, Helm charts and Dockerfiles at each tracked branch's head, on every push.",
		footnote: "Read-only, code is never executed.",
	},
} as const

/** No connected repository: the GitHub on-ramp the other repository scans use. */
export const NotConnected = <M>(h: Html.H<M>, kind: RepoScanFindingKind) =>
	EmptyFrame(h, "GithubIcon", NOT_CONNECTED[kind].title, NOT_CONNECTED[kind].description, [
		LinkButton(h, { href: hrefOf(AppRoute.Integrations({ search: {} })) }, [
			Icon(h, "GithubIcon"),
			"Connect GitHub",
		]),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(NOT_CONNECTED[kind].footnote),
	])

const FOOTNOTE = {
	secret: "Scanned with gitleaks. Only each repository's tracked branch is scanned: the first scan reads its whole history, later ones only new commits. A secret stays open until you triage it: removing it from the code does not revoke it.",
	misconfiguration:
		"Checked with Trivy at the head of each repository's tracked branch; other branches and pull requests are not scanned. Findings are kept per check, file and resource, and marked fixed when a scan no longer finds them.",
} as const

export const Footnote = <M>(h: Html.H<M>, kind: RepoScanFindingKind) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(FOOTNOTE[kind])
