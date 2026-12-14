import theme from "../packages/ui/src/styles/tokens.css?raw"
import list from "postcss/lib/list"
import { checkDeclaration, MASK_PROPERTIES } from "./ui-declarations.ts"
import {
	splitToken,
	isRawShadow,
	rawColorUtility,
	FADED_TEXT,
	arbitraryType,
	ARBITRARY_SPACE,
	tokenChecks,
	KIT_LOOKS,
	isVisualIdentity,
	isLinkLook,
	isRowLook,
	checkTransitions,
	checkPressed,
	unknownColorCheck,
	overBlur,
	hasUiMotion,
	parseDurationMs,
	MAX_UI_DURATION_MS,
} from "./oxlint-plugins/style-checks.mjs"

const unknownColor = unknownColorCheck(theme)
const checks = Object.entries(tokenChecks).map(([name, check]) => [
	name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
	check,
])
function classes(value, target, report) {
	if (typeof value !== "string" || !value) return
	const tokens = value.split(/\s+/).filter(Boolean)
	const parts = tokens.map((token) => {
		const { variants, utility } = splitToken(token)
		return { variants, utility: utility.replace(/^!|!$/g, "") }
	})
	const motion = hasUiMotion(parts)
	if (value.includes("transition")) checkTransitions(parts, () => report("instant-state"))
	if (value.includes("hover:")) checkPressed(parts, () => report("hover-needs-active"))
	for (const part of parts) {
		const { utility } = part
		if (unknownColor(part)) report("no-unknown-color-token")
		if (overBlur(utility)) report("max-blur")
		if (rawColorUtility(utility)) report("no-raw-color")
		if (isRawShadow(utility)) report("no-raw-shadow")
		if (FADED_TEXT.test(utility)) report("no-faded-text")
		if (arbitraryType(utility)) report("no-arbitrary-text-size")
		if (ARBITRARY_SPACE.test(utility)) report("no-arbitrary-spacing")
		if (motion && parseDurationMs(utility) > MAX_UI_DURATION_MS) report("max-animation-duration")
		for (const [rule, check] of checks) if (check(part)) report(rule)
	}
	if (!target) return
	if (target === "kit") {
		if (tokens.some(isVisualIdentity)) report("kit-class-layout-only")
		return
	}
	if (target === "a" && (isLinkLook(tokens) || isRowLook(tokens))) report("no-raw-link")
	const plain = tokens.filter((_, i) => parts[i].variants.length === 0)
	if (KIT_LOOKS.some((look) => look.element.test(target) && look.match(plain)))
		report("no-handrolled-kit-look")
}

const own = (value, key) => (value == null ? undefined : Object.getOwnPropertyDescriptor(value, key)?.value)

function inline(style, report) {
	if (!style) return
	const entries = []
	if (typeof style === "string") {
		for (const text of list.split(style, [";"], false)) {
			const colon = text.indexOf(":")
			if (colon > 0)
				entries.push([text.slice(0, colon).trim().toLowerCase(), text.slice(colon + 1).trim()])
		}
	} else if (typeof style === "object") {
		for (const key of Object.keys(style)) {
			const value = own(style, key)
			if ((typeof value === "string" && value !== "") || typeof value === "number")
				entries.push([
					key.startsWith("--") ? key : key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
					String(value),
				])
		}
	}
	let counts
	for (const [key, value] of entries) {
		if (key === "animation-iteration-count") counts = list.comma(value.toLowerCase())
		if (key === "animation") counts = undefined
	}
	for (const [key, value] of entries) {
		// Literal colour data displayed by a picker, a chart or a public page preview.
		if (
			key === "--model-brand" &&
			/^(?:#[0-9a-f]{6}|light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\))$/i.test(value)
		)
			continue
		if (
			/^--(?:color-picker-(?:color|hue)|series-ink|series-color|preview-(?:bg|fg|line|card|primary|muted|ok|degraded))$/.test(
				key,
			) &&
			/^(?:#[0-9a-f]{3,8}|(?:oklch|rgb|rgba)\([\d.,% /]+\))$/i.test(value)
		)
			continue
		checkDeclaration(
			key,
			value,
			MASK_PROPERTIES.has(key),
			key === "animation-duration" ? counts : undefined,
			report,
		)
	}
}

const seen = new Set()
// Never include runtime data in diagnostics or change a value passed to a builder.
export function checkStyle(value, kind, target, site, onTestFinished) {
	function report(rule) {
		const message = "[runtime-ui] " + site + " maple/" + rule
		// Effect UI can catch errors raised during rendering. Fail the current test
		// outside that boundary and let the view finish rendering normally.
		if (onTestFinished !== undefined) {
			const error = new Error(message)
			onTestFinished(() => {
				throw error
			})
			return
		}
		if (!seen.has(message)) {
			seen.add(message)
			console.error(message)
		}
	}
	if (kind === "class") classes(value, target, report)
	else if (kind === "style") inline(value, report)
	else if (kind === "property") inline({ [target]: value }, report)
	else {
		if (target === "stack") target = kind === "options" ? (own(value, "as") ?? "div") : "div"
		classes(own(value, kind === "options" ? "className" : "class"), target, report)
		inline(own(value, "style"), report)
	}
	return value
}
