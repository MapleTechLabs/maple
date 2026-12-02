// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount, UiSchema, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { LinkButton } from "@maple/views/kit/Button"
import { ContextMenu, ContextMenuEvents } from "@maple/views/kit/ContextMenu"
import { type ContextMenuEntry, ContextMenuView } from "@maple/views/kit/ContextMenuView"
import { Dialog, titleId } from "@maple/views/kit/Dialog"
import { DialogHeader, DialogPortal } from "@maple/views/kit/DialogView"
import { IconTree } from "@maple/views/kit/Icon"
import {
	NavigationMenu,
	type NavigationMenuItem,
	NavigationMenuLink,
	NavigationMenuView,
} from "@maple/views/kit/NavigationMenu"
import { styleText } from "@maple/views/kit/style-text"
import { MapleMark } from "@maple/views/ui/control-icons"
import type { IconNode } from "@maple/views/ui/icon-node"
import type { IconName } from "@maple/views/ui/icons.generated"
import { sheetTitleStyles } from "@maple/views/ui/sheet.styles"
import { Effect, Queue, Schema, Stream, Array as Arr } from "effect"
import { makeIsland } from "../effect-island/island"
import { brandMark, markColor, type BrandMarkId } from "../lib/brand-marks"
import { APP_SIGN_IN_URL, APP_SIGN_UP_URL, APP_URL } from "../lib/app-urls"
import { watchSignedInUser } from "../lib/clerk-session"
import { featureBySlug, features } from "../lib/features"
import { isPillar, PILLARS, type PillarIcon } from "../lib/feature-pillars"
import { NAV_ICONS, RESOURCE_ICONS, type ResourceIcon } from "../lib/nav-icons"
import { formatStars, GITHUB_REPO_URL, OCTOCAT_PATH } from "../lib/github-stars"
import { featurePath, featuresIndexPath, useCasePath } from "../lib/page-registry"
import { identifyLanding, trackLanding } from "../lib/telemetry"
import { useCases } from "../lib/use-cases"
import * as m from "../paraglide/messages.js"
import { broadcastSignedIn } from "./auth-signal"

/**
 * The site header on every page: the mega-menu (desktop), the menu sheet (below `lg`), the
 * logo's brand-asset menu, and the Log in / CTA pair that follows the visitor's Clerk session.
 */

// LINKS

/** `mark` is a vendor's brand mark, shown beside the label (the compare links). */
type MenuLink = Readonly<{ href: string; label: () => string; desc?: () => string; mark?: BrandMarkId }>

const localized = (locale: string, path: string): string => (locale === "en" ? path : `/${locale}${path}`)

type PillarLink = MenuLink & Readonly<{ icon: PillarIcon }>

// From the registry, so a renamed or retired feature cannot leave a dead pillar behind.
// Labels stay thunks: Paraglide resolves the locale per call, at render.
const pillarLinks = (locale: string): ReadonlyArray<PillarLink> =>
	Arr.flatMap(PILLARS, ({ slug, icon }) => {
		const feature = featureBySlug(slug)
		return feature === undefined
			? []
			: [
					{
						href: featurePath(locale, slug),
						label: feature.navLabel,
						desc: feature.navDesc,
						icon,
					},
				]
	})

/** Every feature that is not a pillar, then Maple Local. */
const moreLinks = (locale: string): ReadonlyArray<MenuLink> => [
	...Arr.map(
		Arr.filter(features, (feature) => !isPillar(feature.slug)),
		(feature) => ({ href: featurePath(locale, feature.slug), label: feature.navLabel }),
	),
	{ href: localized(locale, "/local"), label: () => m.nav_local() },
]

const useCaseLinks = (locale: string): ReadonlyArray<MenuLink> =>
	Arr.map(useCases, (useCase) => ({
		href: useCasePath(locale, useCase.slug),
		label: useCase.navLabel,
		desc: useCase.navDesc,
	}))

const integrationLinks = (locale: string): ReadonlyArray<MenuLink> => [
	{
		href: localized(locale, "/integrations"),
		label: () => m.nav_all_integrations(),
		desc: () => m.nav_desc_all_integrations(),
	},
	{
		href: localized(locale, "/integrations/nextjs"),
		label: () => m.nav_nextjs(),
		desc: () => m.nav_desc_nextjs(),
	},
	{
		href: localized(locale, "/integrations/python"),
		label: () => m.nav_python(),
		desc: () => m.nav_desc_python(),
	},
	{
		href: localized(locale, "/integrations/nodejs"),
		label: () => m.nav_nodejs(),
		desc: () => m.nav_desc_nodejs(),
	},
]

// Brand names, not translated; the "Switching from" heading carries the comparison.
const COMPARE: ReadonlyArray<Readonly<{ slug: string; mark: BrandMarkId; name: string }>> = [
	{ slug: "datadog", mark: "datadog", name: "Datadog" },
	{ slug: "grafana", mark: "grafana", name: "Grafana" },
	{ slug: "new-relic", mark: "newrelic", name: "New Relic" },
	{ slug: "honeycomb", mark: "honeycomb", name: "Honeycomb" },
	{ slug: "signoz", mark: "signoz", name: "SigNoz" },
	{ slug: "axiom", mark: "axiom", name: "Axiom" },
	{ slug: "better-stack", mark: "betterstack", name: "Better Stack" },
	{ slug: "dash0", mark: "dash0", name: "Dash0" },
]

const compareLinks = (locale: string): ReadonlyArray<MenuLink> =>
	Arr.map(COMPARE, ({ slug, mark, name }) => ({
		href: localized(locale, `/compare/${slug}`),
		label: () => name,
		mark,
	}))

type ResourceLink = MenuLink & Readonly<{ icon: ResourceIcon }>

const resourceLinks = (locale: string): ReadonlyArray<ResourceLink> => [
	{
		href: "/guides",
		label: () => m.nav_guides(),
		desc: () => m.nav_desc_guides(),
		icon: "BookBookmarkIcon",
	},
	{ href: "/blog", label: () => m.nav_blog(), desc: () => m.nav_desc_blog(), icon: "PenWritingIcon" },
	{
		href: "/changelog",
		label: () => m.nav_changelog(),
		desc: () => m.nav_desc_changelog(),
		icon: "CircleHalfDottedClockIcon",
	},
	{
		href: "/customers",
		label: () => m.nav_customers(),
		desc: () => m.nav_desc_customers(),
		icon: "UsersIcon",
	},
	{
		href: localized(locale, "/roadmap"),
		label: () => m.footer_roadmap(),
		desc: () => m.nav_desc_roadmap(),
		icon: "RoadmapIcon",
	},
	{
		href: localized(locale, "/opentelemetry"),
		label: () => m.footer_opentelemetry(),
		desc: () => m.nav_desc_opentelemetry(),
		icon: "PlugIcon",
	},
]

/** The plain links after the menus, in the header and the sheet. */
const pageLinks = (locale: string): ReadonlyArray<Readonly<{ href: string; label: string }>> => [
	{ href: "/docs", label: m.nav_docs() },
	{ href: localized(locale, "/pricing"), label: m.nav_pricing() },
]

// MODEL

const NavBarProps = Schema.Struct({ locale: Schema.String, stars: Schema.NullOr(Schema.Number) })
type NavBarProps = typeof NavBarProps.Type

const NavBarModel = Schema.Struct({
	isSheetOpen: Schema.Boolean,
	/** Null until Clerk names a user; `isAnnounced` once the header told the page either way. */
	userId: Schema.NullOr(Schema.String),
	isAnnounced: Schema.Boolean,
	/** Below `sm`, while the page's hero CTA is on screen. */
	isCtaCollapsed: Schema.Boolean,
})
type NavBarModel = typeof NavBarModel.Type

// MESSAGE

const NavBarMessage = UiSchema.TaggedEnum({
	RequestedSheetOpen: {},
	RequestedSheetClose: {},
	ClickedSheetLink: {},
	PickedLogoItem: { index: Schema.Finite },
	ChangedSignedInUser: { userId: Schema.NullOr(Schema.String) },
	ChangedCtaCollapsed: { isCollapsed: Schema.Boolean },
})
type NavBarMessage = typeof NavBarMessage.Type

// COMMANDS

/** Tells the hero CTA and late islands (`maple:signed-in`), and names the session's visitor. */
const AnnounceSignedInUser = Command.make(
	"AnnounceSignedInUser",
	{ args: { userId: Schema.NullOr(Schema.String) } },
	({ userId }) =>
		Effect.sync(() => {
			broadcastSignedIn(userId !== null)
			// The only place Clerk runs on the site, so the only place that can name the visitor.
			identifyLanding(userId)
			return Component.noop
		}),
)

const MARK_SVG = "/brand/logo/maple-mark-amber.svg"
const BRAND_KIT = "/brand/maple-brand-kit.zip"

class BrandAssetLoadError extends Schema.TaggedError<BrandAssetLoadError>()(
	"@maple/landing/BrandAssetLoadError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const CopyMark = Command.make("CopyMapleMarkSvg", { args: {} }, () =>
	// A chunk that no longer loads (a deploy since, offline) counts as a failed copy.
	Effect.tryPromise({
		try: () => import("../lib/copy-brand-asset"),
		catch: (cause) => new BrandAssetLoadError({ message: "Couldn't load the brand copy module", cause }),
	}).pipe(
		Effect.flatMap(({ copyBrandAsset }) => copyBrandAsset(MARK_SVG)),
		Effect.orElseSucceed(() => false),
		Effect.map((copied) => {
			trackLanding("brand_asset_copied", { asset: MARK_SVG, copied })
			return Component.noop
		}),
	),
)

// A synthesised `download` anchor: the menu item stays one interactive role, not a link in a button.
const DownloadAsset = Command.make("DownloadBrandAsset", { args: { href: Schema.String } }, ({ href }) =>
	Effect.sync(() => {
		trackLanding("brand_asset_downloaded", { asset: href })
		const anchor = document.createElement("a")
		anchor.href = href
		anchor.download = ""
		anchor.click()
		return Component.noop
	}),
)

const OpenBrandPage = Command.make("OpenBrandPage", { args: {} }, () =>
	Effect.sync(() => {
		window.location.assign("/brand")
		return Component.noop
	}),
)

/** The logo menu: each item and what picking it does (`null` draws the separator). */
const LOGO_MENU: ReadonlyArray<Readonly<{
	label: string
	pick: () => Command.Command<Component.Noop>
}> | null> = [
	{ label: "Copy logo as SVG", pick: () => CopyMark.make({}) },
	{ label: "Download logo (SVG)", pick: () => DownloadAsset.make({ href: MARK_SVG }) },
	{ label: "Download brand kit (.zip)", pick: () => DownloadAsset.make({ href: BRAND_KIT }) },
	null,
	{ label: "Brand guidelines", pick: () => OpenBrandPage.make({}) },
]

// MOUNTS

const WatchSignedInUser = Mount.makeStream("WatchSignedInUser", {}, () =>
	watchSignedInUser.pipe(Stream.map((userId) => NavBarMessage.ChangedSignedInUser({ userId }))),
)

/**
 * Collapses the header CTA below `sm` while the page's hero CTA (`[data-hero-cta]`) is on screen;
 * from `sm` up, and on pages without one, it always shows.
 */
const WatchHeroCta = Mount.makeStream("WatchHeroCta", {}, () =>
	Stream.callback<NavBarMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const target = document.querySelector("[data-hero-cta]")
				const desktop = window.matchMedia("(min-width: 640px)")
				let isHeroVisible = false
				const emit = () =>
					Queue.offerUnsafe(
						queue,
						NavBarMessage.ChangedCtaCollapsed({ isCollapsed: isHeroVisible && !desktop.matches }),
					)
				const observer = new IntersectionObserver(([entry]) => {
					isHeroVisible = entry?.isIntersecting ?? false
					emit()
				})
				if (target !== null) {
					observer.observe(target)
					desktop.addEventListener("change", emit)
				}
				return { observer, desktop, emit }
			}),
			({ observer, desktop, emit }) =>
				Effect.sync(() => {
					observer.disconnect()
					desktop.removeEventListener("change", emit)
				}),
		).pipe(Effect.andThen(Effect.never)),
	),
)

// VIEW

type H = Html.H<NavBarMessage>
type Content = View.Content<NavBarMessage>

const MENU_ID = "site-nav"
const SHEET_ID = "site-nav-sheet"
const LOGO_MENU_ID = "site-logo-menu"

/** `BrandMarkIcon.astro`'s markup, for the menu's compare links. */
const brandMarkSvg = (h: H, id: BrandMarkId, className: string) => {
	const mark = brandMark(id)
	const paths =
		mark.layers === undefined
			? [h.path.attrs({ d: mark.path, "fill-rule": mark.fillRule })]
			: Arr.map(mark.layers, (layer) => h.path.attrs({ d: layer.path, fill: layer.fill }))
	const overlay =
		mark.overlay === undefined
			? []
			: [
					h.path.attrs({
						d: mark.overlay.path,
						fill: mark.overlay.fill,
						"fill-rule": mark.overlay.fillRule,
					}),
				]
	return h.svg
		.attrs({
			class: className,
			viewBox: mark.viewBox ?? "0 0 24 24",
			fill: "currentColor",
			style: styleText({ color: markColor(mark) }),
			"aria-hidden": "true",
		})
		.children(paths, overlay)
}

const octocat = (h: H, className: string) =>
	h.svg
		.attrs({ class: className, viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" })
		.children(h.path.attr("d", OCTOCAT_PATH))

/** `GithubStarButton.astro`'s markup; `className` carries the flex display. */
const starButton = (h: H, stars: number | null, className: string) =>
	stars === null
		? h.a
				.attrs({
					href: GITHUB_REPO_URL,
					target: "_blank",
					rel: "noopener noreferrer",
					"aria-label": "GitHub",
					class: `items-center text-fg-muted hover:text-fg ${className}`,
				})
				.children(octocat(h, "w-4 h-4"))
		: h.a
				.attrs({
					href: GITHUB_REPO_URL,
					target: "_blank",
					rel: "noopener noreferrer",
					"aria-label": `Star Maple on GitHub, ${formatStars(stars)} stars`,
					class: `items-stretch h-7 overflow-hidden rounded-lg border border-border text-fg-muted hover:border-fg-muted/40 hover:text-fg ${className}`,
				})
				.children(
					h.span.class("flex items-center px-2.5").children(octocat(h, "w-4 h-4")),
					h.span
						.class(
							"flex items-center border-l border-border px-2.5 text-xs font-medium tabular-nums",
						)
						.children(formatStars(stars)),
				)

/**
 * The href flips with the label: signed out, "Get started" has to name `/sign-up`, because the app
 * root sends a session-less visitor to `/sign-in`. The track label tells a conversion from a return.
 */
const ctaButton = (
	h: H,
	options: Readonly<{ isSignedIn: boolean; location: string; className?: string; isHidden?: boolean }>,
) => {
	const href = options.isSignedIn ? APP_URL : APP_SIGN_UP_URL
	const label = options.isSignedIn ? m.nav_dashboard() : m.nav_get_started()
	const isHidden = options.isHidden === true
	return LinkButton(h, { size: "lg", href, className: options.className }, [label]).attrs({
		"data-track": "cta_click",
		"data-track-location": options.location,
		"data-track-label": label,
		"data-track-destination": href,
		"aria-hidden": isHidden ? "true" : undefined,
		tabindex: isHidden ? "-1" : undefined,
	})
}

const eyebrow = (h: H, text: string) =>
	h.div
		.class("px-2")
		.children(
			h.span.class("text-[11px] uppercase tracking-caption font-medium text-primary").children(text),
		)

const linkLabel = (h: H, link: MenuLink, className: string) =>
	h.span
		.class(className)
		.children(
			link.mark === undefined ? [] : [brandMarkSvg(h, link.mark, "h-3.5 w-3.5 shrink-0")],
			link.label(),
		)

const megaLink = (h: H, link: MenuLink) =>
	NavigationMenuLink(
		h,
		{
			href: link.href,
			className:
				"group/link flex flex-col items-start gap-0.5 rounded-md px-2 py-1.5 hover:bg-muted/20",
		},
		[
			linkLabel(
				h,
				link,
				"inline-flex items-center gap-1.5 text-[13px] font-medium text-fg group-hover/link:text-primary",
			),
			link.desc !== undefined &&
				h.span.class("text-[11px] leading-snug text-fg-muted").children(link.desc()),
		],
	)

const megaColumn = (
	h: H,
	group: Readonly<{ title: string; lead?: string; links: ReadonlyArray<MenuLink> }>,
	className?: string,
) =>
	h.div
		.class(cn("px-2 py-4", className))
		.children(
			eyebrow(h, group.title),
			group.lead === undefined
				? []
				: [h.p.class("px-2 pt-0.5 text-[11px] leading-snug text-fg-muted").children(group.lead)],
			h.div
				.class("mt-2 flex flex-col gap-0.5")
				.children(Arr.map(group.links, (link) => megaLink(h, link))),
		)

/** A link with its icon in a bordered square, the label and a two-line description beside it. */
const iconTile = (h: H, link: MenuLink, icon: IconNode, iconName: IconName) =>
	NavigationMenuLink(
		h,
		{
			href: link.href,
			className: "group/pillar flex flex-row items-start gap-3 rounded-lg p-2.5 hover:bg-muted/20",
		},
		[
			h.span
				.class(
					"flex size-8 shrink-0 items-center justify-center rounded-md border border-border text-fg-muted group-hover/pillar:border-primary/40 group-hover/pillar:text-primary",
				)
				.children(IconTree(h, icon, iconName, { size: 16 })),
			h.span
				.class("flex min-w-0 flex-col gap-0.5")
				.children(
					h.span.class("text-[13px] font-medium text-fg").children(link.label()),
					link.desc !== undefined &&
						h.span
							.class("line-clamp-2 text-[11px] leading-snug text-fg-muted")
							.children(link.desc()),
				),
		],
	)

const pillarTile = (h: H, link: PillarLink) => iconTile(h, link, NAV_ICONS[link.icon], link.icon)

const resourceTile = (h: H, link: ResourceLink) => iconTile(h, link, RESOURCE_ICONS[link.icon], link.icon)

const alsoLink = (h: H, link: MenuLink) =>
	NavigationMenuLink(
		h,
		{
			href: link.href,
			className:
				"inline-flex w-auto flex-none rounded-md px-2 py-1 text-xs font-medium text-fg-muted hover:bg-muted/20 hover:text-fg",
		},
		[link.label()],
	)

const menuFooter = (h: H, href: string, label: string, cta: string) =>
	NavigationMenuLink(
		h,
		{
			href,
			className:
				"group/cta flex items-center justify-between rounded-none border-t border-border px-4 py-3 hover:bg-muted/20",
		},
		[
			h.span.class("text-xs text-fg-muted").children(label),
			h.span
				.class(
					"inline-flex items-center gap-1 text-xs text-primary transition-transform group-hover/cta:translate-x-0.5",
				)
				.children(cta),
		],
	)

/** Nine pillars, the rest of the platform as one quiet line, the way to all of it below. */
const productMenu = (h: H, locale: string): ReadonlyArray<Content> => [
	h.div
		.class("w-[840px] max-w-[calc(100vw-1.5rem)]")
		.children(
			h.div
				.class("grid grid-cols-3 gap-1 p-3")
				.children(Arr.map(pillarLinks(locale), (link) => pillarTile(h, link))),
			h.div
				.class("border-t border-border px-4 py-3")
				.children(
					h.span
						.class("text-[11px] uppercase tracking-caption font-medium text-primary")
						.children(m.nav_also_in_maple()),
					h.div
						.class("-mx-2 mt-1.5 flex flex-wrap gap-0.5")
						.children(Arr.map(moreLinks(locale), (link) => alsoLink(h, link))),
				),
			menuFooter(h, featuresIndexPath(locale), m.nav_product_footer(), m.nav_product_footer_cta()),
		),
]

/** Who it is for and how to get there: use cases, SDKs, and the tools people move from. */
const solutionsMenu = (h: H, locale: string): ReadonlyArray<Content> => [
	h.div
		.class("grid w-[760px] max-w-[calc(100vw-1.5rem)] grid-cols-[1fr_1fr_1.2fr]")
		.children(
			megaColumn(h, { title: m.nav_use_cases(), links: useCaseLinks(locale) }),
			megaColumn(
				h,
				{ title: m.nav_integrations(), links: integrationLinks(locale) },
				"border-l border-border",
			),
			h.div
				.class("border-l border-border px-2 py-4")
				.children(
					eyebrow(h, m.nav_switching_from()),
					h.div
						.class("mt-2 grid grid-cols-2 gap-0.5")
						.children(Arr.map(compareLinks(locale), (link) => megaLink(h, link))),
				),
		),
]

const resourcesMenu = (h: H, locale: string): ReadonlyArray<Content> => [
	h.div
		.class("grid w-[560px] max-w-[calc(100vw-1.5rem)] grid-cols-2 gap-1 p-3")
		.children(Arr.map(resourceLinks(locale), (link) => resourceTile(h, link))),
]

const PAGE_LINK_CLASS =
	"inline-flex h-10 w-max items-center justify-center bg-transparent px-2.5 py-1.5 text-[15px] font-medium text-fg-muted hover:bg-muted/20 hover:text-fg"

const trigger = (
	value: string,
	label: string,
	content: ReadonlyArray<Content>,
): NavigationMenuItem<NavBarMessage> => ({
	_tag: "Trigger",
	value,
	label,
	className:
		"h-10 bg-transparent hover:bg-muted/20 text-[15px] text-fg-muted hover:text-fg data-popup-open:text-fg",
	contentClassName: "p-0",
	content,
})

const desktopMenu = (h: H, locale: string) =>
	h.div.class("absolute left-1/2 hidden -translate-x-1/2 lg:block").children(
		NavigationMenu(h, {
			key: MENU_ID,
			props: { id: MENU_ID },
			view: (nav) =>
				NavigationMenuView(h, nav, {
					className: "flex",
					items: [
						trigger("product", m.nav_product(), productMenu(h, locale)),
						trigger("solutions", m.nav_solutions(), solutionsMenu(h, locale)),
						trigger("resources", m.nav_resources(), resourcesMenu(h, locale)),
						...Arr.map(pageLinks(locale), (link): NavigationMenuItem<NavBarMessage> => ({
							_tag: "Item",
							content: [
								h.a.attrs({ href: link.href, class: PAGE_LINK_CLASS }).children(link.label),
							],
						})),
					],
				}),
		}),
	)

const MENU_ICON_LINES = ["6", "12", "18"]

const sheetHeading = (h: H, text: string) =>
	h.span.class("text-[11px] text-primary uppercase tracking-caption font-medium").children(text)

const sheetLink = (h: H, href: string, className: string) =>
	h.a.attrs({ href, class: className }).on("click", NavBarMessage.ClickedSheetLink())

const sheetGroup = (h: H, title: string, links: ReadonlyArray<MenuLink>) =>
	h.div.children(
		h.span.class("text-[10px] text-fg-muted uppercase tracking-caption").children(title),
		h.div
			.class("mt-1.5 flex flex-col gap-1")
			.children(
				Arr.map(links, (link) =>
					sheetLink(
						h,
						link.href,
						"inline-flex items-center gap-2 text-xs text-fg-muted hover:text-fg py-1.5",
					).children(linkLabel(h, link, "inline-flex items-center gap-2")),
				),
			),
	)

const sheetContent = (h: H, props: NavBarProps, isSignedIn: boolean): ReadonlyArray<Content> => [
	DialogHeader(h, "sheet").children(
		h.h2
			.attrs({
				class: cn(sheetTitleStyles, "text-fg text-sm font-medium"),
				"data-slot": "sheet-title",
				id: titleId(SHEET_ID),
			})
			.children("Menu"),
	),
	h.nav.class("flex flex-col px-4 pb-6").children(
		h.div
			.class("py-4 border-b border-border")
			.children(
				sheetHeading(h, m.nav_product()),
				h.div
					.class("mt-3 grid grid-cols-2 gap-x-4 gap-y-5")
					.children(
						sheetGroup(h, m.nav_features(), pillarLinks(props.locale)),
						sheetGroup(h, m.nav_also_in_maple(), moreLinks(props.locale)),
					),
				sheetLink(
					h,
					featuresIndexPath(props.locale),
					"mt-5 inline-flex py-1.5 text-xs font-medium text-primary",
				).children(m.nav_product_footer_cta()),
			),
		h.div
			.class("py-4 border-b border-border")
			.children(
				sheetHeading(h, m.nav_solutions()),
				h.div
					.class("mt-3 grid grid-cols-2 gap-x-4 gap-y-5")
					.children(
						sheetGroup(h, m.nav_use_cases(), useCaseLinks(props.locale)),
						sheetGroup(h, m.nav_integrations(), integrationLinks(props.locale)),
						sheetGroup(h, m.nav_switching_from(), compareLinks(props.locale)),
					),
			),
		h.div
			.class("py-4 border-b border-border")
			.children(sheetGroup(h, m.nav_resources(), resourceLinks(props.locale))),
		h.div
			.class("py-4 border-b border-border flex flex-col gap-1")
			.children(
				Arr.map(pageLinks(props.locale), (link) =>
					sheetLink(h, link.href, "text-xs text-fg hover:text-fg py-2 font-medium").children(
						link.label,
					),
				),
			),
		h.div.class("pt-6 flex flex-col gap-4").children(
			h.a
				.attrs({
					href: GITHUB_REPO_URL,
					target: "_blank",
					rel: "noopener noreferrer",
					class: "flex items-center justify-between text-xs text-fg-muted hover:text-fg",
				})
				.children(
					h.span.class("flex items-center gap-2").children(octocat(h, "w-4 h-4"), "GitHub"),
					props.stars === null
						? []
						: [h.span.class("tabular-nums").children(formatStars(props.stars))],
				),
			ctaButton(h, { isSignedIn, location: "nav_mobile" }),
		),
	),
]

/** The hamburger (below `lg`, where the centred list no longer fits) and the sheet it opens. */
const mobileMenu = (h: H, props: NavBarProps, model: NavBarModel, isSignedIn: boolean) =>
	Dialog(h, {
		key: SHEET_ID,
		props: { id: SHEET_ID, kind: "sheet", open: model.isSheetOpen },
		onEmit: (event) =>
			event._tag === "RequestedOpen"
				? NavBarMessage.RequestedSheetOpen()
				: NavBarMessage.RequestedSheetClose(),
		view: (dialog) =>
			h.div.class("contents").children(
				dialog
					.trigger(h.button)
					.attrs({
						type: "button",
						class: "lg:hidden inline-flex size-11 items-center justify-center text-fg-muted hover:text-fg",
						"aria-label": "Open menu",
					})
					.children(
						h.svg
							.attrs({
								class: "w-6 h-6",
								viewBox: "0 0 24 24",
								fill: "none",
								stroke: "currentColor",
								"stroke-width": "2",
								"stroke-linecap": "square",
							})
							.children(
								Arr.map(MENU_ICON_LINES, (y) =>
									h.line.attrs({ x1: "4", y1: y, x2: "20", y2: y }),
								),
							),
					),
				DialogPortal(h, dialog, {
					className: "w-full sm:max-w-sm bg-bg overflow-y-auto",
					side: "right",
					hasDescription: false,
				})?.children(sheetContent(h, props, isSignedIn)) ?? [],
			),
	})

/** Right-click on the header logo offers the brand assets instead of the browser's menu. */
const logo = (h: H, locale: string) =>
	ContextMenu(h, {
		key: LOGO_MENU_ID,
		props: { id: LOGO_MENU_ID },
		onEmit: (event) =>
			ContextMenuEvents.match(event, {
				SelectedItem: ({ index }) => NavBarMessage.PickedLogoItem({ index }),
				SelectedSubItem: () => undefined,
			}),
		view: (menu) =>
			ContextMenuView(h, menu, {
				className: "w-56 p-1",
				triggerClassName: "flex items-center",
				entries: Arr.map(LOGO_MENU, (item): ContextMenuEntry<NavBarMessage> =>
					item === null ? { _tag: "Separator" } : { _tag: "Item", label: item.label },
				),
				triggerContent: [
					h.a
						.attrs({ href: localized(locale, "/"), class: "flex items-center gap-2.5" })
						.children(
							IconTree(h, MapleMark, "MapleMark", {
								size: 26,
								className: "text-primary shrink-0",
							}),
							h.span.class("text-fg font-medium text-sm").children("Maple"),
						),
				],
			}),
	})

// The CTA folds into nothing (width, padding, border, the gap before it) while collapsed.
const CTA_CLASS =
	"text-[15px] overflow-hidden transition-[max-width,opacity,margin,padding] duration-300 ease-out motion-reduce:transition-none"
const CTA_COLLAPSED = "pointer-events-none max-w-0 border-0 px-0 opacity-0 -ml-3"
const CTA_SHOWN = "max-w-48 opacity-100 ml-0"

const NavBarView = (h: H, props: NavBarProps, model: NavBarModel) => {
	const isSignedIn = model.userId !== null
	return h.div
		.class("relative flex items-center justify-between h-full w-full")
		.onMount(WatchSignedInUser({}))
		.children(
			// The list is centred absolutely, not laid out between the groups, so the asymmetric
			// right group (star pill, Log in, CTA) cannot pull it off centre.
			logo(h, props.locale),
			desktopMenu(h, props.locale),
			h.div
				.class("flex items-center gap-3 sm:gap-4")
				.onMount(WatchHeroCta({}))
				.children(
					starButton(h, props.stars, "hidden sm:inline-flex"),
					isSignedIn
						? []
						: [
								h.a
									.attrs({
										href: APP_SIGN_IN_URL,
										"data-track": "cta_click",
										"data-track-location": "nav_login",
										"data-track-label": m.nav_login(),
										"data-track-destination": APP_SIGN_IN_URL,
										class: "hidden text-[15px] font-medium text-fg-muted hover:text-fg md:inline-flex",
									})
									.children(m.nav_login()),
							],
					ctaButton(h, {
						isSignedIn,
						location: "nav",
						className: cn(CTA_CLASS, model.isCtaCollapsed ? CTA_COLLAPSED : CTA_SHOWN),
						isHidden: model.isCtaCollapsed,
					}),
					mobileMenu(h, props, model, isSignedIn),
				),
		)
}

/**
 * The site header on every page. Its icons are inlined trees (`nav-icons`), never the kit's `Icon`
 * by name: the registry is 90 kB gzip and the nav loads everywhere.
 */
const NavBarRoot = Html.component({
	name: "NavBar",
	props: NavBarProps,
	model: NavBarModel,
	message: NavBarMessage,
}).make({
	init: () => ({ isSheetOpen: false, userId: null, isAnnounced: false, isCtaCollapsed: false }),
	update: {
		RequestedSheetOpen: ($) => $.evolve({ isSheetOpen: true }),
		RequestedSheetClose: ($) => $.evolve({ isSheetOpen: false }),
		// The link navigates on its own; the sheet just closes.
		ClickedSheetLink: ($) => $.evolve({ isSheetOpen: false }),
		PickedLogoItem: ($, { index }) => {
			const item = LOGO_MENU[index]
			return item === undefined || item === null ? $.model : $.run(item.pick())
		},
		// Clerk re-emits on every change of its resources; the page only hears about changes.
		ChangedSignedInUser: ($, { userId }) =>
			$.model.isAnnounced && userId === $.model.userId
				? $.model
				: $.evolve({ userId, isAnnounced: true }).run(AnnounceSignedInUser.make({ userId })),
		ChangedCtaCollapsed: ($, { isCollapsed }) => $.evolve({ isCtaCollapsed: isCollapsed }),
	},
	view: (h, model) => NavBarView(h, h.props, model),
})

export const NavBar = makeIsland({ component: NavBarRoot, Props: NavBarProps })
