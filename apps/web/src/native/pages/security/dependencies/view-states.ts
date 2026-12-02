// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { DependencyScanRepository } from "@maple/domain/http"
import { AppRoute, hrefOf } from "../../../route"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { placeholder } from "../kit/parts"
import type { Message, Model } from "./model"
import { scanButton } from "./view-repositories"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The Dependencies tab's whole-tab states: loading, no GitHub, first scan pending.

type H = Html.H<Message>

export const dependenciesLoading = (h: H): ReadonlyArray<View.Content<Message>> => [
	VStack(h, { gap: "4" }).attrs({ "aria-busy": "true", "aria-label": "Loading" }).children(placeholder(h, "h-8 w-72")
// EUI-TODO: no Effect UI kit port of `placeholder` (page/kit/parts) yet: port it to the kit first
, placeholder(h, "h-9 w-full")
// EUI-TODO: no Effect UI kit port of `placeholder` (page/kit/parts) yet: port it to the kit first
, placeholder(h, "h-80 w-full")
// EUI-TODO: no Effect UI kit port of `placeholder` (page/kit/parts) yet: port it to the kit first
),
]

/** No connected repository: the GitHub on-ramp the code audits use. */
export const notConnected = (h: H) =>
	Empty(h, emptyFrameClass("dashed")).children(EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, "GithubIcon")), EmptyTitle(h).children("Connect a repository to scan its dependencies"), EmptyDescription(h).children("Maple reads the lockfiles on each repository's tracked branch, matches every package against OSV.dev and rescans on every push.")), EmptyContent(h).children(LinkButton(h, { href: hrefOf(AppRoute.Integrations({ search: {} })) }, [
					Icon(h, "GithubIcon"),
					"Connect GitHub",
				]), Typography(h, { size: "xs", tone: "muted", as: "p" }).children("npm, pnpm, Yarn, Bun, Go and Cargo lockfiles. Read-only, code is never executed.")))

/** Connected, never scanned: the first scan follows the connection or the next push. */
export const firstScan = (
	h: H,
	model: Model,
	repositories: ReadonlyArray<DependencyScanRepository>,
) => {
	const only = repositories.length === 1 ? (repositories[0] ?? null) : null
	return Empty(h, "rounded-md border border-dashed md:py-14").children(EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, "CubeIcon")), EmptyTitle(h).children("First scan is on its way"), EmptyDescription(h).children("Each connected repository is scanned shortly after it is connected and again on every push to its tracked branch.")), (only === null ? [] : [EmptyContent(h).children(scanButton(h, model, only))]))
}

export const footnote = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children("Advisories from ", TextLink(h, { tone: "muted", className: "underline", href: "https://osv.dev" }).attrs({ target: "_blank", rel: "noopener noreferrer" }).children("OSV.dev"), ". Findings are kept per lockfile and package, and marked fixed when a scan no longer finds them.")
