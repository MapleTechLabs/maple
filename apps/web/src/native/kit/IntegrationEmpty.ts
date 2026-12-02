// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { vstackClass } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"
import type { IntegrationBrand, IntegrationFeature } from "../../page/kit/integration-empty"

// An integration page's empty state (Effect UI), as `page/kit/integration-empty`: the brand plate,
// what the page will show, and the way to connect. A brand's `glyph` (a Foldkit view) is not
// drawn here: a mark outside the generated icon set comes as the plate's `glyph` option.

/** The brand's mark on a tinted plate. */
export const IntegrationIconPlate = <M>(
	h: Html.H<M>,
	brand: IntegrationBrand,
	options: Readonly<{
		size?: number
		plateClassName?: string
		/** A mark outside the generated set (a chat connector manifest's paths), in place of `brand.icon`. */
		glyph?: View.Content<M>
		/** A badge pinned over the plate (a warning on a deactivated integration). */
		overlay?: View.Content<M>
	}> = {},
) =>
	h.span
		.attrs({
			"aria-hidden": "true",
			class: cn(
				"relative inline-flex shrink-0 items-center justify-center border border-border-subtle bg-card",
				options.plateClassName ?? "size-12 rounded-lg",
			),
		})
		.attr("style", styleText({ "--tile-accent": brand.accent }))
		.children(
			h.span.class("absolute inset-0 rounded-[inherit] opacity-70").attr(
				"style",
				styleText({
					background:
						brand.iconClassName !== undefined
							? "radial-gradient(circle at 30% 20%, color-mix(in srgb, var(--muted-foreground) 22%, transparent), transparent 70%)"
							: "radial-gradient(circle at 30% 20%, color-mix(in srgb, var(--tile-accent) 16%, transparent), transparent 70%)",
				}),
			),
			h.span
				.class(cn("relative", brand.iconClassName))
				.attr(
					"style",
					brand.iconClassName === undefined ? styleText({ color: brand.accent }) : undefined,
				)
				.children(options.glyph ?? Icon(h, brand.icon, { size: options.size ?? 22 })),
			options.overlay,
		)

/** What the page will show, one card per feature. */
export const IntegrationEmptyFeatures = <M>(h: Html.H<M>, features: ReadonlyArray<IntegrationFeature>) =>
	h.ul.class("grid grid-cols-1 gap-3 text-left @2xl/page:grid-cols-3").children(
		...Arr.map(features, (feature, index) =>
			HStack(h, {
				align: "stretch",
				as: "li",
				className:
					"animate-in fade-in slide-in-from-bottom-1 [animation-duration:300ms] motion-reduce:animate-none",
			})
				.attr(
					"style",
					styleText({ animationDelay: `${50 + index * 50}ms`, animationFillMode: "backwards" }),
				)
				.children(
					Panel(h, { className: "flex-1 gap-2 border-border-subtle px-4 py-3.5" }).children(
						Eyebrow(h, { variant: "label" }, [feature.label]),
						h.span.class("text-base/5 font-semibold tracking-tight").children(feature.title),
						h.p.class("text-xs/4 text-muted-foreground").children(feature.description),
					),
				),
		),
	)

const BACKER =
	"absolute bottom-0.5 flex size-11 items-center justify-center rounded-xl-inset border border-border-subtle bg-muted text-foreground-subtle opacity-80"

/** A mark outside the generated icon set, drawn at a size: the plate's and the backers' twin. */
export type BrandGlyphs<M> = Readonly<{
	glyph: (size: number) => View.Content<M>
	backer: (size: number) => View.Content<M>
}>

/** Two dim backer plates fanned behind the brand plate; `glyphs` stand in for the brand's icons. */
export const IntegrationEmptyMedia = <M>(h: Html.H<M>, brand: IntegrationBrand, glyphs?: BrandGlyphs<M>) => {
	const backerIcon = brand.backerIcon ?? brand.icon
	const backer = () => (glyphs === undefined ? Icon(h, backerIcon, { size: 20 }) : glyphs.backer(20))
	return HStack(h, { align: "end", justify: "center", className: "relative mb-1 h-16 shrink-0" })
		.attr("aria-hidden", "true")
		.children(
			h.span.class(cn(BACKER, "origin-bottom -translate-x-8 -rotate-10")).children(backer()),
			h.span.class(cn(BACKER, "origin-bottom translate-x-8 rotate-10")).children(backer()),
			IntegrationIconPlate(h, brand, {
				size: 28,
				plateClassName: "relative size-14 rounded-xl shadow-popup",
				...(glyphs !== undefined && { glyph: glyphs.glyph(28) }),
			}),
		)
}

/** The dashed waiting-room card. */
export const IntegrationEmptyCard = <M>(h: Html.H<M>, className?: string) =>
	EmptyMessage(h, {
		dashed: true,
		className: cn(
			"flex min-h-70 flex-col items-center justify-center gap-4 border-input px-6 py-10",
			className,
		),
	})

export const IntegrationEmptyHint = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M> | string>) =>
	h.p.class("max-w-xl text-balance text-sm text-muted-foreground").children(...children)

export const IntegrationEmptyFooter = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M> | string>) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(...children)

/** The feature row, then the card. */
export const IntegrationEmpty = <M>(h: Html.H<M>, className?: string) =>
	h.div.class(cn(vstackClass({ gap: "4" }), className))
