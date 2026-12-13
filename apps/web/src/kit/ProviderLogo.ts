// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import type { AlertDestinationType } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { ManifestGlyph } from "@maple/views/kit/ManifestGlyph"
import { HStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, String as Str } from "effect"
import { brandfetchUrl, destinationProvider } from "../pages/alerts/model/shared/providers"

// `providerLogo` (Effect UI), as `page/alerts/shared/providers`: a destination's brand image, else
// a monogram plate, else the provider's icon.

export type ProviderLogoOptions<M> = Readonly<{
	type: AlertDestinationType
	/** For a `chat` destination, the connector whose mark to draw. */
	chatConnector?: string | undefined
	size?: number | undefined
	className?: string | undefined
	isBare?: boolean | undefined
	/** The brand image failed to load (blocked or 404): the monogram plate shows instead. */
	isLogoBroken: boolean
	/** Omitted where the image already failed elsewhere on the page. */
	onLogoError?: M | undefined
}>

const box = (inner: number) => ({ width: `${inner}px`, height: `${inner}px` })

const plate = <M>(h: Html.H<M>, className: string, style: Readonly<Record<string, string>>) =>
	HStack(h, { align: "center", justify: "center", as: "span", className }).attr("style", styleText(style))

const content = <M>(h: Html.H<M>, options: ProviderLogoOptions<M>, inner: number) => {
	const provider = destinationProvider(options.type, options.chatConnector)
	if (provider.brandfetchDomain !== undefined && !options.isLogoBroken) {
		const image = h.img.attrs({
			src: brandfetchUrl(provider.brandfetchDomain, Num.ReducerMax.combine(Num.multiply(inner, 2), 64)),
			alt: `${provider.label} logo`,
			width: String(inner),
			height: String(inner),
			loading: "lazy",
			referrerpolicy: "no-referrer",
			class: "rounded-md object-contain",
			style: styleText(box(inner)),
		})
		return options.onLogoError === undefined ? image : image.on("error", options.onLogoError)
	}
	if (provider.monogram !== undefined || options.isLogoBroken) {
		const mono = provider.monogram ?? {
			letter: Str.slice(0, 1)(provider.label),
			gradient: [provider.accent, provider.accent] as const,
		}
		return plate(h, "rounded-md font-semibold", {
			...box(inner),
			"font-size": `${Num.round(Num.multiply(inner, 0.55), 0)}px`,
			background: `linear-gradient(135deg, ${mono.gradient[0]}, ${mono.gradient[1]})`,
			color: provider.accentOn,
		}).children(mono.letter)
	}
	if (provider.fallbackGlyph !== undefined)
		return plate(h, "rounded-md", { ...box(inner), color: provider.accent }).children(
			ManifestGlyph(h, provider.fallbackGlyph, Num.round(Num.multiply(inner, 0.65), 0)),
		)
	if (provider.fallbackIcon !== undefined)
		return plate(h, "rounded-md", { ...box(inner), color: provider.accent }).children(
			Icon(h, provider.fallbackIcon, { size: Num.round(Num.multiply(inner, 0.65), 0) }),
		)
	return null
}

/** The brand image, else a monogram plate, else the provider's icon. */
export const ProviderLogo = <M>(h: Html.H<M>, options: ProviderLogoOptions<M>) => {
	const size = options.size ?? 40
	const inner = Num.subtract(size, 14)
	const provider = destinationProvider(options.type, options.chatConnector)
	if (options.isBare === true)
		return h.span.attrs({ class: options.className }).children(content(h, options, inner))
	return h.span
		.attrs({
			class: cn(
				"relative inline-flex shrink-0 items-center justify-center rounded-md border border-border-subtle bg-card",
				options.className,
			),
			style: styleText({ width: `${size}px`, height: `${size}px` }),
		})
		.children(
			h.span.attrs({
				"aria-hidden": "true",
				class: "absolute inset-0 rounded-md opacity-70",
				style: styleText({
					background: `radial-gradient(circle at 30% 20%, ${provider.accentBg}, transparent 70%)`,
				}),
			}),
			h.span.class("relative").children(content(h, options, inner)),
		)
}
