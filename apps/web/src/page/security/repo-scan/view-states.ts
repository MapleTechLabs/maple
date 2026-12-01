import type { RepoScanFindingKind } from "@maple/domain/repo-scan"
import type { Html, HtmlBuilder } from "foldkit/html"
import { AppRoute, hrefOf } from "../../../route"
import { linkButton } from "@maple/views/ui/button"
import {
	empty,
	emptyContent,
	emptyDescription,
	emptyFrameClass,
	emptyHeader,
	emptyMedia,
	emptyTitle,
} from "@maple/views/ui/empty"
import { icon, type IconName } from "@maple/views/ui/icon"
import { typography } from "@maple/views/ui/typography"
import { vstack } from "@maple/views/ui/stack"
import { placeholder } from "../kit/parts"
import type { Message } from "./model"

// The tabs' whole-page states: loading, not enabled, no GitHub.

type H = HtmlBuilder<Message>

export const repoScanLoading = (h: H): ReadonlyArray<Html> => [
	vstack(h, { gap: "4", attributes: [h.AriaBusy(true), h.AriaLabel("Loading")] }, [
		placeholder(h, "h-40 w-full"),
		placeholder(h, "h-80 w-full"),
	]),
]

const emptyFrame = (
	h: H,
	iconName: IconName,
	title: string,
	description: string,
	extra: ReadonlyArray<Html> = [],
): Html =>
	empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, iconName)]),
				emptyTitle(h, [title]),
				emptyDescription(h, [description]),
			]),
			...(extra.length === 0 ? [] : [emptyContent(h, extra)]),
		],
		emptyFrameClass("dashed"),
	)

export const disabled = (h: H, kind: RepoScanFindingKind): Html =>
	emptyFrame(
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
export const notConnected = (h: H, kind: RepoScanFindingKind): Html =>
	emptyFrame(h, "GithubIcon", NOT_CONNECTED[kind].title, NOT_CONNECTED[kind].description, [
		linkButton(h, { href: hrefOf(AppRoute.Integrations({ search: {} })) }, [
			icon(h, "GithubIcon"),
			"Connect GitHub",
		]),
		typography(h, { size: "xs", tone: "muted", as: "p" }, [NOT_CONNECTED[kind].footnote]),
	])

const FOOTNOTE = {
	secret: "Scanned with gitleaks. Only each repository's tracked branch is scanned: the first scan reads its whole history, later ones only new commits. A secret stays open until you triage it: removing it from the code does not revoke it.",
	misconfiguration:
		"Checked with Trivy at the head of each repository's tracked branch; other branches and pull requests are not scanned. Findings are kept per check, file and resource, and marked fixed when a scan no longer finds them.",
} as const

export const footnote = (h: H, kind: RepoScanFindingKind): Html =>
	typography(h, { size: "xs", tone: "muted", as: "p" }, [FOOTNOTE[kind]])
