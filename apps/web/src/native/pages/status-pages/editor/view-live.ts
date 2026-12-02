// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Where the page is read (the header's line, the block on the live screen and in Who can view),
 * and the screen right after Publish: the page is live, where it lives, and what to do next.
 */
import type { V2StatusPage } from "@maple/domain/http/v2"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import type { View } from "@effect/ui"
import { Option } from "effect"
import { apiPublicUrl } from "../../../../platform/api-base-url"
import { publicPageLink, statusPageHref, statusPageViewHref } from "../api"
import { OpenPreviewButton, OpenPublicPageButton } from "../open-page"
import { EditorMessage as Msg } from "./messages"
import { canBreakGlass, type Ctx, pageUrlOf } from "./reads"
import type { H } from "./view"

/** In place of a link that would not resolve: the stage has no status domain. */
export const NO_DOMAIN_NOTE = "Public address appears once a status domain is configured"

/** The header's address: a link to the public page, or the note while there is no status domain. */
export const AddressLine = (h: H, c: Ctx, page: V2StatusPage) => {
	if (page.visibility === "internal")
		return Typography(h, { size: "xs" }).children(
			TextLink(h, { href: statusPageViewHref(page.id), tone: "muted" }).children(
				"Internal: only members can read it, in Maple",
			),
		)
	const pageUrl = pageUrlOf(c, page)
	// A blank line of the same height until the org key lands, so the header does not shift.
	if (Option.isNone(pageUrl)) return Typography(h, { size: "xs", tone: "muted" }).children(" ")
	const url = pageUrl.value
	if (url === null) return Typography(h, { size: "xs", tone: "muted" }).children(NO_DOMAIN_NOTE)
	// A draft is never published, so its address does not resolve yet: text, not a link.
	if (page.draft) return Typography(h, { size: "xs", tone: "muted", mono: true }).children(url)
	return Typography(h, { size: "xs" }).children(
		TextLink(h, { href: url, tone: "muted", isMono: true })
			.attrs({ target: "_blank", rel: "noopener" })
			.children(url),
	)
}

/** Where the page is read: its full public address, or for an internal page the dev preview. */
export const AddressBlock = (h: H, c: Ctx, page: V2StatusPage) => {
	if (page.visibility === "internal")
		return HStack(h, { gap: "3", justify: "between", align: "center", wrap: true }).children(
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Not served publicly: members read it in Maple.",
			),
			OpenPreviewButton(h, page.id),
		)
	const pageUrl = pageUrlOf(c, page)
	const url = Option.getOrNull(pageUrl)
	if (url === null)
		return VStack(h, { gap: "1.5" }).children(
			Typography(h, { size: "xs", tone: "muted" }).children("Public address"),
			h.p
				.class("rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground")
				// Blank, not the no-domain note, while the org key is still being derived.
				.children(Option.isNone(pageUrl) ? " " : NO_DOMAIN_NOTE),
		)
	return h.div.class("flex flex-col gap-2 sm:flex-row sm:items-end").children(
		h.div.class("min-w-0 flex-1").children(
			CopyableField(h, {
				id: "status-page-public-url",
				label: "Public address",
				value: url,
				copyLabel: "public address",
			}),
		),
		OpenPublicPageButton(h, publicPageLink(page, pageUrl)),
	)
}

/** A freshly issued break-glass token: shown once, with a copy button and Done. */
export const RevealedToken = (h: H, c: Ctx) =>
	c.model.revealedToken !== null &&
	VStack(h, { gap: "2", className: "rounded-md border bg-surface-faint p-3" }).children(
		CopyableField(h, {
			id: "status-page-break-glass-token",
			value: c.model.revealedToken.token,
			copyLabel: "break-glass token",
		}),
		HStack(h, { gap: "3", justify: "between" }).children(
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Store it outside Maple, in your password manager. It is not shown again.",
			),
			Button(h, { size: "sm", variant: "ghost" }, ["Done"]).on("click", Msg.ClickedDismissToken()),
		),
	)

const NextStep = <C extends View.Children<Msg>>(
	h: H,
	options: Readonly<{ title: string; description: string; actions: C; extra?: View.Content<Msg> | false }>,
) =>
	Panel(h, {}).children(
		VStack(h, { gap: "3", className: "p-4" }).children(
			VStack(h, { gap: "1" }).children(
				Heading(h, { level: 3, variant: "subsection" }).children(options.title),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(options.description),
			),
			HStack(h, { gap: "2", align: "stretch", wrap: true }).children(options.actions),
			options.extra,
		),
	)

const BreakGlassStep = (h: H, c: Ctx, page: V2StatusPage) =>
	NextStep(h, {
		title: "Get a break-glass token",
		description:
			"If Maple itself is down, post updates straight to the page with it. Shown once; keep it in your password manager.",
		actions: canBreakGlass(c)
			? [
					Button(
						h,
						{
							size: "sm",
							variant: "outline",
							isLoading: c.model.isChangingBreakGlass && c.model.breakGlassAction === "rotate",
						},
						[
							Icon(h, "KeyIcon"),
							page.break_glass_token_suffix === null
								? "Get break-glass token"
								: "Replace token",
						],
					).on("click", Msg.ClickedRotateToken()),
				]
			: [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Ask an org admin to issue one.",
					),
				],
		extra: RevealedToken(h, c),
	})

/** What the page is now, for whoever can read it: visitors, or only members for an internal page. */
const liveCopy = (page: V2StatusPage): string => {
	if (page.visibility === "internal") return "Only members of this organization can read it, in Maple."
	return page.draft
		? "Visitors can't see it until it is published."
		: "Visitors can read it now. Changes you make go out within a minute."
}

export const LiveView = (h: H, c: Ctx, page: V2StatusPage) =>
	VStack(h, { gap: "8", className: "mx-auto w-full max-w-2xl py-6" }).children(
		VStack(h, { gap: "2" }).children(
			// A draft reached by link, or one whose publish has not been read back yet, is not live.
			page.draft
				? Eyebrow(h, {}, ["Draft"])
				: HStack(h, { gap: "2", align: "center", as: "span", className: "text-success" }).children(
						Icon(h, "CircleCheckIcon", { size: 18 }),
						Eyebrow(h, {}, ["Published"]),
					),
			Heading(h, { level: 2, variant: "title" }).children(
				page.draft
					? `${page.name} is not ${page.visibility === "internal" ? "published" : "public"} yet`
					: `${page.name} is live`,
			),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(liveCopy(page)),
		),
		AddressBlock(h, c, page),
		VStack(h, { gap: "3", as: "section" })
			.attr("aria-labelledby", "status-page-next-steps")
			.children(
				Eyebrow(h, { as: "h2" }, ["Next steps"]).attr("id", "status-page-next-steps"),
				// Break-glass posts to the public address, which an internal page does not answer on.
				page.visibility !== "internal" && BreakGlassStep(h, c, page),
				NextStep(h, {
					title: "Connect an agent",
					description:
						"Agents read and change the page as one JSON document through the API or Maple's MCP server, and post incidents the same way.",
					actions: [
						LinkButton(
							h,
							{
								size: "sm",
								variant: "outline",
								href: statusPageHref(page.id, "settings", "advanced"),
							},
							[Icon(h, "BracketsCurlyIcon"), "Page JSON"],
						),
						LinkButton(h, { size: "sm", variant: "ghost", href: `${apiPublicUrl}/v2/docs` }, [
							Icon(h, "ExternalLinkIcon"),
							"API docs",
						]).attrs({ target: "_blank", rel: "noopener" }),
					],
				}),
			),
		HStack(h, { align: "stretch", justify: "end", className: "border-t pt-4" }).children(
			LinkButton(h, { size: "sm", href: statusPageHref(page.id) }, [
				"Open the editor",
				Icon(h, "ArrowRightIcon"),
			]),
		),
	)
