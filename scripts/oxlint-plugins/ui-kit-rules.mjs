/**
 * Kit-first rules for the dashboard (`apps/web`) and Maple Local (`apps/local-ui`), wired into the
 * `maple` plugin. Pages compose the kit (`packages/views/src/ui`, each app's `src/page/kit`) instead
 * of rebuilding controls from raw elements or the kit's style exports; values come from tokens. See "Build from the kit" in
 * `docs/design-rules.md`.
 *
 * The element rules read Foldkit views and Effect UI views (markup.mjs). An Effect UI file is told
 * the Effect UI kit (`packages/views/src/kit`, `apps/web/src/native/kit`), a Foldkit file the Foldkit one.
 *
 * Every rule here is ratcheted by `ui-kit-baseline.json` (see ratchet.mjs).
 */
import { classStrings, splitToken } from "./design-rules.mjs"
import { elementSites } from "./markup.mjs"
import { ratcheted } from "./ratchet.mjs"

/** A Foldkit kit piece the Effect UI kit has not ported yet. */
const unported = (names, source) =>
	`a port of ${names} (${source}): add it to packages/views/src/kit, then use it`

/** Raw element → the kit call that replaces it. */
const CONTROLS = {
	button: "`button` / `linkButton` (ui/button), `iconButton`, `textLink`, `cardButton`, a clickable `listRow`, `sortButton` (ui/table), or `pressable` (ui/pressable) for a target that draws its own look",
	input: "`input` / `field` (ui/field), `searchInput`, `checkbox`, `switchControl`",
	textarea: "`textarea` (ui/textarea)",
	select: "`select` (ui/select) or `nativeSelect`",
	table: "`table`, `tableRow`, `tableCell` (ui/table)",
	thead: "`tableHeader` (ui/table)",
	tbody: "`tableBody` (ui/table)",
	tr: "`tableRow` (ui/table)",
	th: "`tableHead` (ui/table)",
	td: "`tableCell` (ui/table)",
	dialog: "`formDialog`, `confirmDialog` or the `dialog` component (ui/dialog)",
	label: "`label` (ui/label) or `fieldLabel` (ui/field)",
	hr: "`separator` (ui/display)",
}

/** The same controls in the Effect UI kit. */
const EFFECT_CONTROLS = {
	button: `\`Button\` / \`LinkButton\` (kit/Button), \`BadgeButton\` (kit/Display), \`CopyButton\` (kit/CopyButton), or ${unported("`iconButton`, `textLink`, `pressable`", "ui/button, ui/text-link, ui/pressable")}`,
	input: unported("`input` / `field`, `searchInput`, `checkbox`, `switchControl`", "ui/field"),
	textarea: unported("`textarea`", "ui/textarea"),
	select: unported("`select`", "ui/select"),
	table: unported("`table`, `tableRow`, `tableCell`", "ui/table"),
	thead: unported("`tableHeader`", "ui/table"),
	tbody: unported("`tableBody`", "ui/table"),
	tr: unported("`tableRow`", "ui/table"),
	th: unported("`tableHead`", "ui/table"),
	td: unported("`tableCell`", "ui/table"),
	dialog: unported("`formDialog`, `confirmDialog`, `dialog`", "ui/dialog"),
	label: unported("`label` / `fieldLabel`", "ui/label, ui/field"),
	hr: "`Separator` / `SubtleSeparator` (kit/Display)",
}

const HEADINGS = new Set(["h1", "h2", "h3", "h4"])

/** A chip look on a `code`: a fill, a corner or padding, which is what `inlineCode` draws. */
const isCodeChip = (tokens) =>
	tokens.some((token) => /^(bg-|rounded|p[xytrbl]?-)/.test(splitToken(token).utility))

/** A hand-drawn hairline: a 1px box filled with a border colour. */
const isHairline = (tokens) => {
	const utilities = tokens.map((token) => splitToken(token).utility)
	return (
		utilities.some((utility) => utility === "h-px" || utility === "w-px") &&
		utilities.some((utility) => /^bg-border(-subtle|-strong)?$/.test(utility))
	)
}

const noRawControl = ratcheted("no-raw-control", {
	description: "Pages build controls from the kit, not raw elements.",
	message:
		"`h.{{element}}` rebuilds a kit control. Use {{replacement}}. If the kit lacks the variant you need, add it to the kit component and use it here.",
	collect: (context, push) =>
		elementSites(context, (site) => {
			const { element, effect } = site
			const controls = effect ? EFFECT_CONTROLS : CONTROLS
			if (Object.hasOwn(controls, element))
				return push(site.node, { element, replacement: controls[element] })
			const tokens = site.literalTokens()
			if (tokens === undefined) return
			if (element === "code" && isCodeChip(tokens))
				push(site.node, {
					element,
					replacement: effect
						? "`InlineCode` (kit/InlineCode), with `variant` and `className`"
						: "`inlineCode` (ui/inline-code), with `variant` and `className`",
				})
			else if (
				(element === "ul" || element === "ol") &&
				tokens.some((t) => splitToken(t).utility.startsWith("divide-"))
			)
				push(site.node, {
					element,
					replacement: effect
						? unported("`dividedList` / `gridListRow`", "ui/rule, page/kit/grid-list-row")
						: "`dividedList` (ui/rule) or `gridListRow` (page/kit/grid-list-row)",
				})
			else if (isHairline(tokens))
				push(site.node, {
					element,
					replacement: effect
						? "`Separator` / `SubtleSeparator` (kit/Display)"
						: "`separator` (ui/display)",
				})
		}),
})

const isLinkLook = (tokens) =>
	tokens.some((token) => {
		const { variants, utility } = splitToken(token)
		return (
			utility === "underline" ||
			(variants.length === 0 && utility === "text-primary") ||
			(variants.includes("hover") && utility.startsWith("text-"))
		)
	})

const isRowLook = (tokens) =>
	tokens.some((token) => {
		const { variants, utility } = splitToken(token)
		return variants.includes("hover") && utility.startsWith("bg-")
	})

const noRawLink = ratcheted("no-raw-link", {
	description: "Links that draw a link or row look come from the kit.",
	message:
		"`h.a` hand-styles {{look}}. Use {{replacement}}; if none fits, add the option to the kit component.",
	collect: (context, push) =>
		elementSites(context, (site) => {
			if (site.element !== "a") return
			const tokens = site.literalTokens()
			if (tokens === undefined) return
			if (isRowLook(tokens))
				push(site.node, {
					look: "a row (hover fill)",
					replacement: site.effect
						? unported(
								"`selectableRow`, `laneLink` or a `listRow` with `href`",
								"ui/selectable-row, ui/lane-link, ui/list-row",
							)
						: "`selectableRow` with `href` (ui/selectable-row), `laneLink` (ui/lane-link) or a `listRow` with `href`",
				})
			else if (isLinkLook(tokens))
				push(site.node, {
					look: "a link (underline or hover tone)",
					replacement: site.effect
						? '`LinkButton` with `variant: "link"` (kit/Button) or `BadgeLink` (kit/Display)'
						: "`textLink` with `href` (ui/text-link) or `breadcrumbLink`",
				})
		}),
})

const CLICK_ELEMENTS = new Set([
	"div",
	"span",
	"li",
	"p",
	"img",
	"svg",
	"section",
	"article",
	"header",
	"footer",
	"nav",
])

const noClickableDiv = ratcheted("no-clickable-div", {
	description: "Click targets are buttons, links or kit rows, never a div with a click handler.",
	message:
		"`h.{{element}}` with {{handler}} is a click target keyboards and screen readers can't reach. Use {{replacement}}.",
	collect: (context, push) =>
		elementSites(context, (site) => {
			if (!CLICK_ELEMENTS.has(site.element) || !site.hasClick()) return
			push(
				site.node,
				site.effect
					? {
							element: site.element,
							handler: '`.on("click", …)`',
							replacement: `a kit control (\`Button\` / \`LinkButton\` in kit/Button, \`BadgeButton\` in kit/Display), or ${unported("`pressable`", "ui/pressable")} for a target that draws its own look`,
						}
					: {
							element: site.element,
							handler: "`h.OnClick`",
							replacement:
								"`pressable` (ui/pressable) for a target that draws its own look, or a kit control (`button`, `textLink`, a clickable `listRow` or `tableRow`)",
						},
			)
		}),
})

const noRawHeading = ratcheted("no-raw-heading", {
	description: "Headings come from the kit's heading components.",
	message: "`h.{{element}}` is a hand-styled heading. Use {{replacement}}.",
	collect: (context, push) =>
		elementSites(context, (site) => {
			if (!HEADINGS.has(site.element)) return
			push(site.node, {
				element: site.element,
				replacement: site.effect
					? "`SectionHeading` (native/kit/SectionHeading), `PageTitle` (kit/PageLayout), `PanelTitle` (kit/Panel) or `DetailTitle` (native/kit/DetailHeader); a new heading style needs a port of `heading` (ui/heading) in packages/views/src/kit"
					: "`heading` (ui/heading: display, title, section, subsection, label), `sectionHeading` (page/kit/section-heading), `pageTitle` (ui/page-layout) or `detailTitle` (page/kit/detail-header); a new heading style is a new `heading` variant",
			})
		}),
})

const noKitStylesInPages = ratcheted("no-kit-styles-in-pages", {
	description: "Pages call kit components instead of rebuilding them from their styles.",
	message:
		"`{{source}}` is a kit component's styling. Call its wrapper in packages/views/src/ui (or page/kit) instead; if the wrapper lacks an option you need, add it there.",
	collect: (_context, push) => ({
		ImportDeclaration(node) {
			const source = node.source.value
			if (typeof source === "string" && source.endsWith(".styles")) push(node, { source })
		},
	}),
})

/** What `typography`'s options draw (ui/typography): size, tone, weight, mono, numeric, truncate. */
const TYPOGRAPHY_OPTION =
	/^(?:text-(?:4xs|3xs|2xs|xs|sm|base|lg|foreground|foreground-soft|muted-foreground|foreground-subtle|foreground-faint|primary|severity-error|destructive-foreground|severity-warn|success)|font-(?:normal|medium|semibold|mono)|tabular-nums|truncate)$/
/** Type that has no option yet, and layout `typography`'s `className` takes. */
const TYPOGRAPHY_EXTRA =
	/^(?:leading-|tracking-|uppercase$|lowercase$|capitalize$|italic$|whitespace-|break-|line-clamp-|min-w-0$|shrink-0$|block$|inline-block$|select-all$)/

const TYPOGRAPHY_OPTIONS = "size, tone, weight, mono, numeric, truncate"

const preferTypography = ratcheted("prefer-typography", {
	description: "A run of text on the type scale is `typography`, not a hand-written class string.",
	message: "{{site}} is a run of text. Use {{fix}}; a look the options lack becomes a new option.",
	collect: (context, push) =>
		elementSites(context, (site) => {
			const { element } = site
			if (element !== "span" && element !== "p" && element !== "div") return
			const tokens = site.literalTokens()
			if (tokens === undefined || tokens.length === 0) return
			if (tokens.some((token) => splitToken(token).variants.length > 0)) return
			if (!tokens.some((token) => TYPOGRAPHY_OPTION.test(token))) return
			if (!tokens.every((token) => TYPOGRAPHY_OPTION.test(token) || TYPOGRAPHY_EXTRA.test(token)))
				return
			const classes = tokens.join(" ")
			push(
				site.node,
				site.effect
					? {
							site: `\`h.${element}.class("${classes}")\``,
							fix: `\`Typography(h, { ${TYPOGRAPHY_OPTIONS}, as: "${element}", className }).children(…)\` (kit/Typography)`,
						}
					: {
							site: `\`h.${element}([h.Class("${classes}")])\``,
							fix: `\`typography(h, { ${TYPOGRAPHY_OPTIONS}, as: "${element}", className }, children)\` (ui/typography)`,
						},
			)
		}),
})

const STACK_ELEMENTS = new Set(["div", "span", "section", "header", "footer", "ul", "li", "nav"])
const STACK_OPTIONS = "gap, align, justify, wrap, shrink, grow, inline, as, className"

const preferStack = ratcheted("prefer-stack", {
	description: "A flex row or column is `hstack` / `vstack`.",
	message:
		"`h.{{element}}` with `{{display}}` is a flex {{direction}}. Use {{call}}; padding, borders and sizes go in `className`.",
	collect: (context, push) =>
		elementSites(context, (site) => {
			const { element } = site
			if (!STACK_ELEMENTS.has(element)) return
			const tokens = site.literalTokens()
			if (tokens === undefined) return
			const parsed = tokens.map(splitToken)
			const display = parsed.find(
				({ variants, utility }) =>
					variants.length === 0 && (utility === "flex" || utility === "inline-flex"),
			)
			if (display === undefined) return
			// A responsive or toggled display (`hidden md:flex`) is layout the stack can't own.
			if (parsed.some(({ utility }) => utility === "hidden" || utility === "contents")) return
			if (
				parsed.some(
					({ variants, utility }) =>
						variants.length > 0 && /^(flex|inline-flex|block|grid|flex-(col|row))$/.test(utility),
				)
			)
				return
			if (parsed.some(({ utility }) => /^flex-(row|col)-reverse$/.test(utility))) return
			const isColumn = parsed.some(
				({ variants, utility }) => variants.length === 0 && utility === "flex-col",
			)
			const stack = isColumn ? "vstack" : "hstack"
			push(site.node, {
				element,
				display: display.utility,
				direction: isColumn ? "column" : "row",
				call: site.effect
					? `\`${isColumn ? "VStack" : "HStack"}(h, { ${STACK_OPTIONS} }).children(…)\` (kit/Stack)`
					: `\`${stack}(h, { ${STACK_OPTIONS} }, children)\` (ui/stack)`,
			})
		}),
})

const RAW_COLOR_PATTERN = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/
/** A hand-written colour; `url(#id)` points at an SVG definition and is not one. */
const isRawColor = (text) => RAW_COLOR_PATTERN.test(text.replace(/url\(#[^)]*\)/g, ""))
const PALETTE =
	/^-?(?:bg|text|border(?:-[xytrblse])?|ring(?:-offset)?|outline|divide|fill|stroke|from|via|to|decoration|caret|accent|placeholder)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|white|black)(?:\/\S+)?$/
/** Style properties whose value is a colour (CSS and camelCase spellings). */
const COLOR_PROPERTIES = new Set([
	"color",
	"background",
	"background-color",
	"backgroundColor",
	"border-color",
	"borderColor",
	"outline-color",
	"outlineColor",
	"fill",
	"stroke",
	"stop-color",
	"stopColor",
	"caret-color",
	"text-decoration-color",
])

const propertyName = (key) =>
	key.type === "Identifier"
		? key.name
		: key.type === "Literal" && typeof key.value === "string"
			? key.value
			: undefined

const noRawColor = ratcheted("no-raw-color", {
	description: "Colours come from the colour tokens.",
	message:
		"`{{token}}` is a hand-picked colour. Use a colour token (`bg-surface-sunken`, `text-primary-foreground`, `var(--color-…)` in a style); a new colour (a vendor's brand colour too) gets a token in packages/ui/src/styles/tokens.css.",
	collect: (_context, push) => ({
		...classStrings((node, tokens) => {
			for (const token of tokens) {
				const { utility } = splitToken(token)
				const bracket = utility.indexOf("-[")
				if ((bracket !== -1 && isRawColor(utility.slice(bracket))) || PALETTE.test(utility))
					push(node, { token })
			}
		}),
		Property(node) {
			const name = propertyName(node.key)
			if (name === undefined || !COLOR_PROPERTIES.has(name)) return
			const value = node.value
			const text =
				value.type === "Literal" && typeof value.value === "string"
					? value.value
					: value.type === "TemplateLiteral"
						? value.quasis.map((quasi) => quasi.value.raw).join("")
						: undefined
			if (text !== undefined && isRawColor(text)) push(node, { token: `${name}: ${text}` })
		},
	}),
})

const noArbitraryTextSize = ratcheted("no-arbitrary-text-size", {
	description: "Type sizes, line heights and tracking come from the type scale.",
	message:
		"`{{token}}` is a hand-picked type value. Use the type scale (`text-4xs` … `text-xl`), a spacing-scale line height (`leading-4.5` is 18px) or a tracking token; a new value gets a token in tokens.css.",
	collect: (_context, push) =>
		classStrings((node, tokens) => {
			for (const token of tokens) {
				const { utility } = splitToken(token)
				if (
					/^text-\[(?:length:)?\d*\.?\d+(?:px|rem|em)\]/.test(utility) ||
					/^(?:leading|tracking)-\[(?!var\()/.test(utility)
				)
					push(node, { token })
			}
		}),
})

const noArbitrarySpacing = ratcheted("no-arbitrary-spacing", {
	description: "Padding, margins and gaps come from the spacing scale.",
	message:
		"`{{token}}` is a hand-picked space. Use the spacing scale (one step is 4px: `{{suggestion}}`); an offset from a scale value is `calc(--spacing(n)-1px)`.",
	collect: (_context, push) =>
		classStrings((node, tokens) => {
			for (const token of tokens) {
				const { utility } = splitToken(token)
				const match =
					/^(-?(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]))-\[(\d*\.?\d+)(px|rem)\]$/.exec(
						utility,
					)
				if (match === null) continue
				const px = match[3] === "rem" ? Number(match[2]) * 16 : Number(match[2])
				push(node, { token, suggestion: `${match[1]}-${px / 4}` })
			}
		}),
})

/** Text greys and tones that must draw solid. */
const FADED_TEXT =
	/^text-(?:foreground|foreground-soft|muted-foreground|foreground-subtle|foreground-faint|primary|destructive|destructive-foreground|success|warning|info|severity-(?:trace|debug|info|warn|error|fatal))\/\d+$/

const noFadedText = ratcheted("no-faded-text", {
	description: "Text draws in solid steps, never a faded colour.",
	message:
		"`{{token}}` fades text, which reads differently on every surface. Use a solid step: `text-foreground-soft`, `text-muted-foreground`, `text-foreground-subtle`, `text-foreground-faint` (a tone keeps its full colour).",
	collect: (_context, push) =>
		classStrings((node, tokens) => {
			for (const token of tokens) if (FADED_TEXT.test(splitToken(token).utility)) push(node, { token })
		}),
})

export const uiKitRules = {
	"no-arbitrary-spacing": noArbitrarySpacing,
	"no-arbitrary-text-size": noArbitraryTextSize,
	"no-clickable-div": noClickableDiv,
	"no-faded-text": noFadedText,
	"no-kit-styles-in-pages": noKitStylesInPages,
	"no-raw-color": noRawColor,
	"no-raw-control": noRawControl,
	"no-raw-heading": noRawHeading,
	"no-raw-link": noRawLink,
	"prefer-stack": preferStack,
	"prefer-typography": preferTypography,
}
