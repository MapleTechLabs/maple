import theme from "../packages/ui/src/styles/tokens.css?raw"
import { checkInline } from "./ui-declarations.mjs"
import { checkClasses, unknownColorCheck } from "./oxlint-plugins/style-checks.mjs"

const unknownColor = unknownColorCheck(theme)
const own = (value, key) => (value == null ? undefined : Object.getOwnPropertyDescriptor(value, key)?.value)

const seen = new Set()
function logOnce(message) {
	if (seen.has(message)) return
	seen.add(message)
	console.error(message)
}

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
		logOnce(message)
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

// TanStack resolves canvas paints through a hidden span. Its tooltip shell
// writes fallback CSS before Maple's custom body takes over (plot-tooltip.css).
// Keep checking all other declarations, including the actual tooltip contents.
function chartLibraryValue(element, key, value) {
	if (key === "color")
		return (
			element.matches('.ts-chart-canvas > span[aria-hidden="true"]') &&
			element.style.width === "0px" &&
			element.style.height === "0px" &&
			element.style.visibility === "hidden"
		)
	if (key === "border-radius" && element.matches(".ts-chart-tooltip.maple-plot-tooltip"))
		return value === "0px" || value.startsWith("var(--ts-chart-tooltip-border-radius,")
	return (
		key === "box-shadow" &&
		element.matches(".ts-chart-tooltip.maple-plot-tooltip") &&
		value.startsWith("var(--ts-chart-tooltip-shadow,")
	)
}

// Inspect authored values. Computed styles turn tokens into literal colours and
// reading them on every update would force layout in a live stream.
export function observeStyles(root, report) {
	function inspect(element, name, value) {
		if (!value) return
		const tag = element.localName.includes("-") ? "custom-element" : element.localName
		const emit = (rule) => report("[runtime-ui] DOM " + tag + "." + name + " maple/" + rule)
		if (name === "class") checkClasses(value, "", emit, unknownColor)
		else checkInline(value, emit, { libraryValue: (key, css) => chartLibraryValue(element, key, css) })
	}
	function scan(node, added) {
		if (!(node instanceof Element) || added.has(node)) return
		added.add(node)
		for (const child of node.querySelectorAll("[class],[style]")) added.add(child)
	}
	function read(records) {
		const added = new Set()
		const changed = { class: new Set(), style: new Set() }
		for (const record of records) {
			if (record.type === "childList") {
				for (const node of record.addedNodes) scan(node, added)
			} else {
				// An update may be overwritten or removed before the observer runs.
				inspect(record.target, record.attributeName, record.oldValue)
				changed[record.attributeName].add(record.target)
			}
		}
		// Moving a cursor or virtual row should never recheck its unchanged class list.
		for (const name of ["class", "style"]) {
			for (const element of added) changed[name].add(element)
			for (const element of changed[name]) inspect(element, name, element.getAttribute(name))
		}
	}
	const observer = new MutationObserver(read)
	observer.observe(root, {
		subtree: true,
		childList: true,
		attributeFilter: ["class", "style"],
		attributeOldValue: true,
	})
	read([{ type: "childList", addedNodes: [root] }])
	return () => {
		const pending = observer.takeRecords()
		observer.disconnect()
		read(pending)
	}
}

if (import.meta.env?.DEV && !import.meta.env.TEST && typeof document !== "undefined") {
	const root = document.getElementById("app") ?? document.getElementById("root")
	if (root) {
		const stop = observeStyles(root, logOnce)
		import.meta.hot?.dispose(stop)
	}
}
