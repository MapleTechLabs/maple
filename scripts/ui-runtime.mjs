import theme from "../packages/ui/src/styles/tokens.css?raw"
import { checkInline } from "./ui-declarations.mjs"
import { checkClasses, unknownColorCheck } from "./oxlint-plugins/style-checks.mjs"

const unknownColor = unknownColorCheck(theme)
const own = (value, key) => (value == null ? undefined : Object.getOwnPropertyDescriptor(value, key)?.value)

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
	if (kind === "class") checkClasses(value, target, report, unknownColor)
	else if (kind === "style") checkInline(value, report)
	else if (kind === "property") checkInline({ [target]: value }, report)
	else {
		if (target === "stack") target = kind === "options" ? (own(value, "as") ?? "div") : "div"
		checkClasses(own(value, kind === "options" ? "className" : "class"), target, report, unknownColor)
		checkInline(own(value, "style"), report)
	}
	return value
}
