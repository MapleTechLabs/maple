#!/usr/bin/env bun
/**
 * Dashboard stylesheet rules. oxlint reads no CSS, so `maple/no-raw-color` never sees a hex,
 * `rgb()`, `oklch()` or named colour in a stylesheet. This fails on any outside the token files
 * (packages/ui/src/styles/tokens.css, syntax-tokens.css) and vendored files (first line
 * `/* Vendored verbatim`). Masks, and custom properties a mask reads, may use opaque black.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { Array as Arr, String as Str } from "effect"
import { list, parse } from "postcss"

const root = join(import.meta.dir, "..")
const DIRS = ["apps/web/src", "apps/local-ui/src", "packages/views/src", "packages/ui/src"]
const TOKEN_FILES = new Set(["packages/ui/src/styles/tokens.css", "packages/ui/src/styles/syntax-tokens.css"])

const MASK_PROPERTIES = new Set(["mask", "mask-image", "-webkit-mask", "-webkit-mask-image"])
const MASK_BLACK = /^(?:#000(?:000)?|black|rgba?\(\s*0\s+0\s+0\s*\/[^)]*\))$/i

const NAMED =
	"black|white|red|green|blue|gray|grey|yellow|orange|purple|pink|navy|teal|silver|maroon|olive|lime|aqua|fuchsia|cyan|magenta|brown|gold|indigo|violet"
/** A hex colour, a colour function call, or a named colour as a whole word. */
const COLOR = new RegExp(
	`(?<!url\\()#[0-9a-f]{3,8}\\b|\\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\\((?:[^()]|\\([^()]*\\))*\\)|(?<![\\w-])(?:${NAMED})(?![\\w-])`,
	"gi",
)

type Violation = { readonly line: number; readonly message: string }

function* walk(dir: string): Generator<string> {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) yield* walk(path)
		else if (Str.endsWith(".css")(path)) yield path
	}
}

// In each transition or animation the first time is the duration. The second is the delay.
// PostCSS keeps timing functions such as cubic-bezier(...) together when splitting the list.
const tooSlow = (value: string) => {
	const parts = list.space(value)
	if (parts.includes("infinite")) return false
	const duration = Arr.findFirst(parts, (part) => /^(?:\d*\.)?\d+m?s$/.test(part))
	if (duration._tag === "None") return false
	const time = duration.value
	return Number.parseFloat(time) > (Str.endsWith("ms")(time) ? 300 : 0.3)
}

const WEIGHT = /^(?:bold|bolder|lighter|\d+(?:\.\d+)?)$/i
const invalidWeight = (part: string) => WEIGHT.test(part) && !["400", "500", "600"].includes(part)

export const checkCss = (source: string): ReadonlyArray<Violation> => {
	const sheet = parse(source)
	const masks = new Set(MASK_PROPERTIES)
	sheet.walkDecls((decl) => {
		if (!MASK_PROPERTIES.has(decl.prop)) return
		for (const match of decl.value.matchAll(/var\(\s*(--[\w-]+)/g))
			if (match[1] !== undefined) masks.add(match[1])
	})
	const violations: Violation[] = []
	sheet.walkDecls((decl) => {
		const prop = Str.toLowerCase(decl.prop)
		const value = decl.value
		const report = (message: string) => {
			violations.push({ line: decl.source?.start?.line ?? 1, message })
		}
		for (const [color] of value.matchAll(COLOR)) {
			if (masks.has(decl.prop) && MASK_BLACK.test(color)) continue
			if (/^\w+\(\s*from\s/.test(color)) continue
			report(`Use a colour token for ${color}`)
		}
		if (/^(?:animation|transition)(?:-duration)?$/.test(prop) && Arr.some(list.comma(value), tooSlow))
			report(`Keep UI motion at or below 300ms (${prop}: ${value})`)
		if (prop === "box-shadow" && !/^(?:none|inherit|initial|unset|var\(--[\w-]+\))$/.test(value))
			report("Use a shadow token for box-shadow")
		if (/^border(?:-[a-z]+-[a-z]+)?-radius$/.test(prop) && /(?:^|\s|\/)\d*\.?\d+[a-z]+\b/i.test(value))
			report("Use a radius token for corners")
		if (prop === "letter-spacing" && /^-?(?:\d*\.)?\d+[a-z]+$/i.test(value))
			report("Use a tracking token for letter-spacing")
		// A unitless number after the slash is line height, not weight.
		if (
			(prop === "font-weight" || prop === "font") &&
			Arr.some(list.space(value.split("/")[0] ?? ""), invalidWeight)
		)
			report("Use normal, medium or semibold type")
	})
	return violations
}

if (import.meta.main) {
	let failed = false
	for (const dir of DIRS) {
		for (const file of walk(join(root, dir))) {
			const path = relative(root, file)
			if (TOKEN_FILES.has(path)) continue
			const raw = readFileSync(file, "utf8")
			if (Str.startsWith("/* Vendored verbatim")(raw)) continue
			for (const { line, message } of checkCss(raw)) {
				failed = true
				console.error(`${path}:${line}  ${message}`)
			}
		}
	}
	if (failed) process.exit(1)
	console.log("Dashboard CSS checks passed.")
}
