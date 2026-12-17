import { checkInline } from "../ui-declarations.mjs"
import { classLists, complete, styleValues } from "./class-values.mjs"
import { chainAfter, classArguments } from "./markup.mjs"
import { unknownColor } from "./design-rules.mjs"
import { checkClasses } from "./style-checks.mjs"
import { styleSites } from "./style-sites.mjs"

// Direct literal classes already have dedicated source rules. Check assembled values
// as one list so interactions can span arguments and chained builder calls.
function classInputs(node, kind) {
	const call = node.parent
	if (call.type === "CallExpression" && ["class", "attr", "attrs"].includes(call.callee.property?.name))
		return classArguments([
			{ method: call.callee.property.name, args: call.arguments },
			...chainAfter(call).calls,
		])
	if (kind === "options") return [{ optionsObject: node, key: "className" }]
	return [node]
}

function literal(arg) {
	if (!arg?.optionsObject) return arg?.type === "Literal"
	const object = arg.optionsObject
	return (
		object.type === "ObjectExpression" &&
		object.properties.every(
			(p) =>
				p.type === "Property" &&
				!p.computed &&
				((p.key.name ?? p.key.value) !== arg.key || p.value.type === "Literal"),
		)
	)
}

// Evaluate the same inputs as the runtime guard, including alternatives that no test renders.
export const styleStates = {
	meta: {
		type: "problem",
		docs: { description: "Check statically resolvable style alternatives." },
		messages: { bad: "A possible style violates maple/{{rule}}. {{detail}}" },
	},
	create(context) {
		const filename = context.filename.replaceAll("\\", "/")
		if (filename.endsWith(".test.ts")) return {}
		const page = !/(?:^|\/)(?:packages\/ui|src\/(?:kit|lab|testing))\//.test(filename)
		const checked = new WeakSet()
		const visited = new WeakSet()
		const check = (node, kind, target) => {
			if (!node || node.type === "SpreadElement") return
			const reported = new Set()
			const report = (rule, detail = "") => {
				if (reported.has(rule)) return
				reported.add(rule)
				context.report({ node, messageId: "bad", data: { rule, detail } })
			}
			const options = kind === "options" || kind === "attrs"
			if ((kind === "class" || options) && !checked.has(node)) {
				const inputs = classInputs(node, kind)
				for (const input of inputs) if (input) checked.add(input.optionsObject ?? input)
				if (inputs.length > 1 || !literal(inputs[0])) {
					for (const tokens of classLists(context, inputs)) {
						// Unknown inputs could supply a missing pressed state. Other known tokens
						// still carry useful information, including a transition next to a hover.
						const known = tokens.filter((token) => !token.includes("\0"))
						const emit = (rule) => {
							if (rule !== "hover-needs-active" || complete(tokens)) report(rule)
						}
						checkClasses(known.join(" "), "", emit, unknownColor)
					}
				}
			}
			if (kind === "class") return
			for (const css of styleValues(context, node, options ? "style" : undefined, visited)) {
				if (kind === "property") {
					if (!css.includes("\0")) checkInline({ [target]: css }, report)
				} else checkInline(css, report, { partial: true })
			}
		}
		const sites = styleSites(context.sourceCode.ast, page, check)
		// A serializer can sit behind a callback or opaque wrapper. Inspect its
		// own input if it wasn't already reached from a builder or DOM write.
		const serializers = []
		return {
			...sites,
			CallExpression(node) {
				sites.CallExpression(node)
				if (node.callee.name === "styleText") serializers.push(node)
			},
			"Program:exit"() {
				for (const node of serializers) if (!visited.has(node)) check(node.arguments[0], "style")
			},
		}
	},
}
