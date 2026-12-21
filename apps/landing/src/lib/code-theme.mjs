// @ts-check
import vitesseDark from "@shikijs/themes/vitesse-dark"

// vitesse-dark renders punctuation, comments and quote marks below WCAG AA (2.3-3.9:1 on its
// #121212 background). Lift just those tokens to >= 5:1 and keep them quieter than code text.
/** @type {Record<string, string>} */
const replacements = {
	"#666666": "#858585",
	"#758575dd": "#8b9b8b",
	"#c98a7d77": "#c98a7d",
	"#b8a96577": "#b8a965",
}

// The theme's .d.mts imports @shikijs/core, which it never declares, so bun's global store
// leaves it untyped. Type the one shape this file reads.
/** @type {{ tokenColors?: Array<{ settings: { foreground?: string } }> }} */
const base = vitesseDark

export const codeTheme = {
	...vitesseDark,
	name: "maple-vitesse-dark",
	...(base.tokenColors !== undefined && {
		tokenColors: base.tokenColors.map((token) => {
			const fg = token.settings.foreground?.toLowerCase()
			return fg && fg in replacements
				? { ...token, settings: { ...token.settings, foreground: replacements[fg] } }
				: token
		}),
	}),
}
