// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { CardButton } from "@maple/views/kit/CardButton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	DEFAULT_STATUS_PAGE_THEME,
	type ResolvedStatusPageTheme,
	resolveStatusPageTheme,
	STATUS_PAGE_PRESET_DEFAULTS,
	type StatusPageThemeAppearance,
	type StatusPageThemePreset,
} from "@maple/domain/status-page"
import { Number as Num, Array as Arr } from "effect"

// The theme presets as small cards (Effect UI), shared by the builder's Look and the Settings
// appearance, as `page/status-pages/shared/look` draws them.

/** Maple in its own colours; the others are named after the shadcn themes they come from. */
export const PRESETS: ReadonlyArray<{ value: StatusPageThemePreset; label: string }> = [
	{ value: "default", label: "Default" },
	{ value: "maple", label: "Maple" },
	{ value: "mono", label: "Mono" },
	{ value: "midnight", label: "Cosmic Night" },
	{ value: "paper", label: "Vintage Paper" },
]

export const APPEARANCES: ReadonlyArray<{ value: StatusPageThemeAppearance; label: string }> = [
	{ value: "auto", label: "Auto" },
	{ value: "light", label: "Light" },
	{ value: "dark", label: "Dark" },
]

type Scheme = ResolvedStatusPageTheme["light"]

/** Values from the public page being previewed, including customer branding. */
export const previewColors = (scheme: Scheme) => ({
	"--preview-bg": scheme.bg,
	"--preview-fg": scheme.fg,
	"--preview-line": scheme.line,
	"--preview-card": scheme.card,
	"--preview-primary": scheme.primary,
	"--preview-muted": scheme.muted,
	"--preview-ok": scheme.ok,
	"--preview-degraded": scheme.degraded,
})

/** One mode of the preset as a tiny page: its brand mark and type, a card, and uptime bars. */
const miniPage = <M>(h: Html.H<M>, scheme: Scheme, tokens: ResolvedStatusPageTheme) => {
	const radius = `${Num.round(Num.divideUnsafe(tokens.radiusPx, 3), 0)}px`
	return VStack(h, { gap: "1.5", justify: "center", grow: true, as: "span", className: "px-2" })
		.attr(
			"style",
			styleText({
				...previewColors(scheme),
				"--preview-radius": radius,
				backgroundColor: "var(--preview-bg)",
				color: "var(--preview-fg)",
				fontFamily: tokens.fontStack,
			}),
		)
		.children(
			HStack(h, { gap: "1", as: "span" }).children(
				h.span.class("size-2.5").attr(
					"style",
					styleText({
						backgroundColor: "var(--preview-primary)",
						borderRadius: "var(--preview-radius)",
					}),
				),
				h.span.class("text-xs/none font-semibold").children("Aa"),
			),
			HStack(h, { align: "stretch", as: "span", className: "gap-px p-1" })
				.attr(
					"style",
					styleText({
						backgroundColor: "var(--preview-card)",
						border: "1px solid var(--preview-line)",
						borderRadius: "var(--preview-radius)",
					}),
				)
				.children(
					Arr.map(["ok", "ok", "ok", "degraded", "ok", "ok"], (color) =>
						h.span
							.class("h-2 flex-1 rounded-2xs")
							.attr("style", styleText({ backgroundColor: `var(--preview-${color})` })),
					),
				),
		)
}

/** One preset: its light and dark modes side by side as tiny pages. */
const presetCard = <M>(
	h: Html.H<M>,
	preset: (typeof PRESETS)[number],
	options: Readonly<{
		selected: StatusPageThemePreset
		isDisabled: boolean
		onPick: (preset: StatusPageThemePreset) => M
	}>,
) => {
	const tokens = resolveStatusPageTheme({
		...DEFAULT_STATUS_PAGE_THEME,
		...STATUS_PAGE_PRESET_DEFAULTS[preset.value],
		preset: preset.value,
	})
	const isSelected = options.selected === preset.value
	return CardButton(h, {
		isSelected,
		isDisabled: options.isDisabled,
		className: "flex flex-col gap-1.5 rounded-lg p-1.5 text-xs disabled:opacity-64",
	})
		.key(preset.value)
		.on("click", options.onPick(preset.value))
		.children(
			HStack(h, { align: "stretch", as: "span", className: "h-16 overflow-hidden rounded-md border" })
				.attr("aria-hidden", "true")
				.children(miniPage(h, tokens.light, tokens), miniPage(h, tokens.dark, tokens)),
			h.span.class("truncate px-0.5 font-medium text-foreground").children(preset.label),
		)
}

export const PresetCards = <M>(
	h: Html.H<M>,
	options: Readonly<{
		selected: StatusPageThemePreset
		isDisabled: boolean
		onPick: (preset: StatusPageThemePreset) => M
	}>,
) =>
	h.div
		.class("grid grid-cols-2 gap-2 sm:grid-cols-3")
		.attrs({ role: "group", "aria-label": "Preset" })
		.children(Arr.map(PRESETS, (preset) => presetCard(h, preset, options)))
