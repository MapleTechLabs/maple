// Rewrites Foldkit view code to Effect UI view code, by printing the AST back with the rewritten
// nodes spliced into the original text. What it cannot decide it leaves as `// EUI-TODO: why`.
import { attributeRule, type ValueKind } from "./attributes"
import {
	childNodes,
	field,
	isNode,
	lookup,
	list,
	memberPath,
	nameOf,
	parse,
	stringValue,
	text,
	type Node,
} from "./ast"
import { eventRule, MODIFIERS, type EventRule } from "./events"
import { COMPONENT_PORTS, kitEntry, kitModuleOf, type KitEntry } from "./kit-map"

export const HEADER =
	"// Effect UI is a public preview: every API is experimental by design here.\n// @effect-diagnostics experimentalApiUsage:off\n"

export type TransformOptions = Readonly<{
	/** The builder's names; `h` by default. */
	builders?: ReadonlyArray<string>
	/** Leave out the two header comment lines (tests of single rules). */
	header?: boolean
}>

export type TransformResult = Readonly<{
	code: string
	todos: ReadonlyArray<string>
	parseErrors: ReadonlyArray<string>
}>

const NON_TAGS = new Set(["submodel", "keyed", "empty", "lazy"])
const FOLDKIT_HTML = new Set(["foldkit/html"])

/** One step of an Effect UI chain: `.name(args)`, or a TODO line. */
type Step =
	| Readonly<{ kind: "call"; name: string; args: string }>
	| Readonly<{ kind: "todo"; reason: string }>

/** A static attribute, gathered into one `.attrs({...})` when there are several. */
type StaticAttr = Readonly<{ name: string; value: string }>

const todoLine = (reason: string): string => `\n// EUI-TODO: ${reason.replace(/\s+/g, " ")}\n`

const quote = (value: string): string => JSON.stringify(value)

const attrKey = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name))

/** Wraps an expression that is not already one token, for use in a ternary or call. */
const paren = (source: string): string => (/^[\w$.]+(\(\))?$|^"[^"]*"$/.test(source) ? source : `(${source})`)

export const transform = (
	filename: string,
	source: string,
	options: TransformOptions = {},
): TransformResult => {
	const parsed = parse(filename, source)
	const builders = new Set(options.builders ?? ["h"])
	const todos: Array<string> = []
	const portImports = new Map<string, Set<string>>()
	let needsOption = false
	/** Inside an unported kit helper's call, whose TODO already covers its attributes. */
	let unported = 0

	const todo = (reason: string): string => {
		todos.push(reason)
		return todoLine(reason)
	}
	const usePort = (entry: KitEntry): string => {
		const names = portImports.get(entry.module) ?? new Set<string>()
		names.add(entry.port)
		portImports.set(entry.module, names)
		return entry.port
	}

	// Imports: local name to the kit module it comes from, and the foldkit/html type names.
	const kitImports = new Map<string, Readonly<{ module: string; imported: string }>>()
	const htmlTypeNames = new Map<string, string>()
	const kitNamespaces = new Map<string, string>()
	for (const statement of list(parsed.program, "body")) {
		if (statement.type !== "ImportDeclaration") continue
		const from = stringValue(field(statement, "source")) ?? ""
		const module = kitModuleOf(from)
		for (const specifier of list(statement, "specifiers")) {
			const local = nameOf(field(specifier, "local"))
			const imported = nameOf(field(specifier, "imported")) ?? local
			if (local === undefined) continue
			if (specifier.type === "ImportNamespaceSpecifier" && module !== undefined)
				kitNamespaces.set(local, module)
			if (imported === undefined) continue
			if (module !== undefined) kitImports.set(local, { module, imported })
			if (FOLDKIT_HTML.has(from)) htmlTypeNames.set(local, imported)
		}
	}
	const messageType = findMessageType(parsed.program, source, htmlTypeNames)

	const slice = (node: Node): string => source.slice(node.start, node.end)

	/** Prints a node with every rewrite below it applied. */
	const print = (node: Node): string => rewrite(node) ?? splice(node)

	const splice = (node: Node, skip?: (child: Node) => boolean): string => {
		let out = ""
		let position = node.start
		for (const child of childNodes(node)) {
			if (child.start < position) continue
			if (skip?.(child) === true) {
				out += source.slice(position, child.start)
				position = child.end
				continue
			}
			out += source.slice(position, child.start) + print(child)
			position = child.end
		}
		return out + source.slice(position, node.end)
	}

	const isBuilder = (node: Node | undefined): boolean => {
		const name = nameOf(node)
		return name !== undefined && builders.has(name)
	}

	/** `h.Name(...)` for a capitalised helper: the helper's name. */
	const helperName = (node: Node): string | undefined => {
		if (node.type !== "CallExpression") return undefined
		const path = memberPath(field(node, "callee"))
		if (path === undefined || !builders.has(path[0]) || !/^[A-Z]/.test(path[1])) return undefined
		return path[1]
	}

	// ---------------------------------------------------------------- attributes

	/** The chain steps for a list of foldkit attributes (an `[h.Class(..), ...]` array's items). */
	const attributeSteps = (items: ReadonlyArray<Node>): Array<Step> => {
		const statics: Array<StaticAttr> = []
		const steps: Array<Step> = []
		for (const item of items) {
			if (item.type === "SpreadElement") {
				steps.push(...spreadSteps(item, statics))
				continue
			}
			const helper = helperName(item)
			if (helper === undefined) {
				steps.push({
					kind: "todo",
					reason: `attribute \`${slice(item)}\` is not a foldkit helper call; chain it by hand`,
				})
				continue
			}
			steps.push(...helperSteps(item, helper, statics, undefined))
		}
		const ordered = order(steps)
		const head = ordered.filter(
			(step) => step.kind === "call" && (step.name === "class" || step.name === "id"),
		)
		return [...head, ...staticSteps(statics), ...ordered.filter((step) => !head.includes(step))]
	}

	/** Steps for one `h.Helper(args)`; `when` makes it conditional (from a conditional spread). */
	const helperSteps = (
		call: Node,
		helper: string,
		statics: Array<StaticAttr>,
		when: string | undefined,
	): ReadonlyArray<Step> => {
		const args = list(call, "arguments")
		const arg = (index: number): string => {
			const node = args[index]
			return node === undefined ? "undefined" : print(node)
		}
		const event = eventRule(helper)
		if (event !== undefined) return eventSteps(call, event, args, when)
		if (helper === "DataAttribute" || helper === "Attribute") {
			const keyNode = args[0]
			const key = stringValue(keyNode)
			const value = conditional(when, arg(1))
			const prefix = helper === "DataAttribute" ? "data-" : ""
			if (key !== undefined) {
				statics.push({ name: prefix + key, value })
				return []
			}
			const name = helper === "DataAttribute" ? `\`data-\${${arg(0)}}\`` : arg(0)
			return [{ kind: "call", name: "attr", args: `${name}, ${value}` }]
		}
		if (helper === "Prop")
			return [{ kind: "call", name: "prop", args: `${arg(0)}, ${conditional(when, arg(1))}` }]
		const rule = attributeRule(helper)
		if (rule === undefined) return [{ kind: "todo", reason: `unknown attribute helper h.${helper}` }]
		if (rule.kind === "todo") return [{ kind: "todo", reason: `${rule.reason}: \`${slice(call)}\`` }]
		if (rule.kind === "method") {
			if (rule.method === "style" && args[0] !== undefined && args[0].type === "ObjectExpression") {
				const style = styleObject(args[0])
				return [
					{
						kind: "call",
						name: "style",
						args: when === undefined ? style : `${when} ? ${style} : {}`,
					},
				]
			}
			if (when === undefined) return [{ kind: "call", name: rule.method, args: arg(0) }]
			if (rule.method === "class")
				return [{ kind: "call", name: "class", args: `${when} ? ${arg(0)} : undefined` }]
			if (rule.method === "disabled")
				return [{ kind: "call", name: "disabled", args: `${when} ? ${arg(0)} : false` }]
			return [
				{ kind: "call", name: rule.method, args: arg(0) },
				{
					kind: "todo",
					reason: `.${rule.method}(...) came from a conditional spread on \`${when}\``,
				},
			]
		}
		const valueNode = args[0]
		const value = attrValue(valueNode, rule.value)
		if (value === null) return []
		statics.push({ name: rule.name, value: conditional(when, value) })
		return []
	}

	/** A style object with Effect UI's camelCase property names (`"min-width"` is `minWidth`). */
	const styleObject = (node: Node): string => {
		const properties = list(node, "properties").map((property) => {
			const key =
				property.type === "Property" && property["computed"] !== true
					? stringValue(field(property, "key"))
					: undefined
			const value = field(property, "value")
			if (key === undefined || value === undefined || key.startsWith("--") || !key.includes("-"))
				return print(property)
			return `${key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}: ${print(value)}`
		})
		return properties.length === 0 ? "{}" : `{ ${properties.join(", ")} }`
	}

	/** The attribute text of a foldkit value; `null` when the attribute is left off. */
	const attrValue = (node: Node | undefined, kind: ValueKind): string | null => {
		if (node === undefined) return "undefined"
		const literal = node.type === "Literal" ? node["value"] : undefined
		switch (kind) {
			case "string":
				return print(node)
			case "number":
				return typeof literal === "number" ? quote(String(literal)) : `String(${print(node)})`
			case "bool-text":
				if (literal === true) return quote("true")
				if (literal === false) return quote("false")
				if (typeof literal === "string") return print(node)
				return `${paren(print(node))} ? "true" : "false"`
			case "presence":
				if (literal === true) return quote("")
				if (literal === false) return null
				return `${paren(print(node))} ? "" : undefined`
		}
	}

	const conditional = (when: string | undefined, value: string): string =>
		when === undefined ? value : `${when} ? ${paren(value)} : undefined`

	/** `...(cond ? [h.A(..)] : [])` becomes conditional steps; any other spread is a TODO. */
	const spreadSteps = (spread: Node, statics: Array<StaticAttr>): ReadonlyArray<Step> => {
		const argument = unwrap(field(spread, "argument"))
		if (argument !== undefined && argument.type === "ConditionalExpression") {
			const test = field(argument, "test")
			const consequent = unwrap(field(argument, "consequent"))
			const alternate = unwrap(field(argument, "alternate"))
			if (test !== undefined && consequent !== undefined && alternate !== undefined) {
				const simple = (node: Node): boolean =>
					node.type === "ArrayExpression" &&
					list(node, "elements").every((item) => helperName(item) !== undefined)
				const branch = (node: Node, when: string): ReadonlyArray<Step> =>
					list(node, "elements").flatMap((item) =>
						helperSteps(item, helperName(item) ?? "", statics, when),
					)
				if (simple(consequent) && simple(alternate)) {
					const condition = paren(print(test))
					return [...branch(consequent, condition), ...branch(alternate, `!${condition}`)]
				}
			}
		}
		const trigger = argument === undefined ? undefined : triggerCall(argument)
		if (trigger !== undefined) return [{ kind: "call", name: "attrs", args: trigger }]
		return [
			{
				kind: "todo",
				reason: `spread attributes \`${slice(spread)}\`: chain them on the builder where they are built`,
			},
		]
	}

	/** `tooltipTrigger(h, ...)` and friends: `tooltipTrigger(...)` returning an attrs record. */
	const triggerCall = (node: Node): string | undefined => {
		if (node.type !== "CallExpression") return undefined
		const kit = kitEntryOf(field(node, "callee"))
		if (kit === undefined || kit.lowering !== "trigger") return undefined
		const args = list(node, "arguments")
		if (!isBuilder(args[0])) return undefined
		return `${usePort(kit)}(${args.slice(1).map(print).join(", ")})`
	}

	const staticSteps = (statics: ReadonlyArray<StaticAttr>): ReadonlyArray<Step> => {
		const first = statics[0]
		if (first === undefined) return []
		if (statics.length === 1)
			return [{ kind: "call", name: "attr", args: `${quote(first.name)}, ${first.value}` }]
		const body = statics.map((attr) => `${attrKey(attr.name)}: ${attr.value}`).join(", ")
		return [{ kind: "call", name: "attrs", args: `{ ${body} }` }]
	}

	/** class and id first, handlers last, TODOs where they fell. */
	const order = (steps: ReadonlyArray<Step>): ReadonlyArray<Step> => {
		const rank = (step: Step): number =>
			step.kind === "todo"
				? 3
				: step.name === "class"
					? 0
					: step.name === "id"
						? 1
						: step.name === "on"
							? 3
							: 2
		return [...steps].sort((a, b) => rank(a) - rank(b))
	}

	// ---------------------------------------------------------------- events

	const eventSteps = (
		call: Node,
		rule: EventRule,
		args: ReadonlyArray<Node>,
		when: string | undefined,
	): ReadonlyArray<Step> => {
		const handler = args[0]
		if (rule.kind === "todo") return [{ kind: "todo", reason: `${rule.reason}: \`${slice(call)}\`` }]
		if (handler === undefined) return [{ kind: "todo", reason: `\`${slice(call)}\` has no handler` }]
		if (rule.kind === "mount")
			return [
				{ kind: "call", name: "onMount", args: print(handler) },
				{ kind: "todo", reason: "OnMount: port the mount to an Effect UI Mount (AGENTS.md, Mounts)" },
			]
		if (rule.kind === "message" || rule.kind === "outside") {
			const message = print(handler)
			const value =
				rule.kind === "outside"
					? `({ within }) => (within${when === undefined ? "" : ` || !${when}`} ? undefined : ${message})`
					: when === undefined
						? message
						: `() => (${when} ? ${message} : undefined)`
			const steps: Array<Step> = [{ kind: "call", name: "on", args: `${quote(rule.event)}, ${value}` }]
			if (rule.kind === "message" && rule.note !== undefined)
				steps.push({ kind: "todo", reason: `${rule.note}: \`${slice(call)}\`` })
			const extra = args[1]
			if (extra !== undefined)
				steps.push({
					kind: "todo",
					reason: `click options \`${slice(extra)}\` dropped: Effect UI takes \`{ preventDefault }\` only`,
				})
			return steps
		}
		const steps: Array<Step> = []
		let fn = callbackHandler(handler, rule, steps)
		if (when !== undefined) fn = `${when} ? ${paren(fn)} : () => undefined`
		const options = rule.preventDefault === true ? ", { preventDefault: true }" : ""
		steps.unshift({ kind: "call", name: "on", args: `${quote(rule.event)}, ${fn}${options}` })
		if (rule.note !== undefined) steps.push({ kind: "todo", reason: rule.note })
		return steps
	}

	/** Rewrites `(a, b) => body` to take the event's payload: `({ field: a }) => body`. */
	const callbackHandler = (
		handler: Node,
		rule: Extract<EventRule, { kind: "callback" }>,
		steps: Array<Step>,
	): string => {
		const wrap = (body: string): string =>
			rule.optional === true ? `Option.getOrUndefined(${body})` : body
		if (rule.optional === true) needsOption = true
		const isArrow = handler.type === "ArrowFunctionExpression" || handler.type === "FunctionExpression"
		const params = isArrow ? list(handler, "params") : []
		const body = isArrow ? field(handler, "body") : undefined
		const arity = rule.params.length + (rule.modifiers === true ? 1 : 0)
		if (!isArrow || body === undefined || body.type === "BlockStatement" || params.length > arity) {
			if (isArrow && body !== undefined && body.type === "BlockStatement") {
				steps.push({
					kind: "todo",
					reason: `handler with a block body: map its arguments to the ${rule.event} payload by hand`,
				})
				return print(handler)
			}
			const fields = rule.params.flatMap((param) => ("field" in param ? [param.field] : []))
			const call = `${paren(print(handler))}(${rule.params
				.map((param, index) =>
					"field" in param
						? param.field
						: rule.modifiers === true && index === 1
							? modifiersObject()
							: "undefined",
				)
				.join(", ")})`
			const names = rule.modifiers === true ? [...fields, ...Object.values(MODIFIERS)] : fields
			return `({ ${names.join(", ")} }) => ${wrap(call)}`
		}
		const bindings: Array<string> = []
		let bodyText = print(unwrap(body) ?? body)
		for (const [index, param] of params.entries()) {
			const target = rule.params[index]
			if (rule.modifiers === true && index === 1) {
				const mapped = modifierBindings(param, bodyText)
				if (mapped === undefined) {
					steps.push({
						kind: "todo",
						reason: `keyboard modifiers \`${slice(param)}\`: read shift/ctrl/alt/meta from the payload`,
					})
					bindings.push(...Object.values(MODIFIERS))
					continue
				}
				bindings.push(...mapped.bindings)
				bodyText = mapped.body
				continue
			}
			const name = nameOf(param)
			if (target === undefined || name === undefined) {
				steps.push({
					kind: "todo",
					reason: `handler parameter \`${slice(param)}\` needs a manual port`,
				})
				continue
			}
			if ("missing" in target) {
				if (name.startsWith("_") || !new RegExp(`\\b${name}\\b`).test(bodyText)) continue
				steps.push({
					kind: "todo",
					reason: `${rule.event} payload has no ${target.missing} (parameter \`${name}\`)`,
				})
				continue
			}
			if (name.startsWith("_") && !new RegExp(`\\b${name}\\b`).test(bodyText)) continue
			bindings.push(name === target.field ? name : `${target.field}: ${name}`)
		}
		const pattern = bindings.length === 0 ? "()" : `({ ${bindings.join(", ")} })`
		const bare = unwrap(body) ?? body
		const bodyOut =
			bare.type === "ObjectExpression" || (bare !== body && rule.optional !== true)
				? `(${bodyText})`
				: bodyText
		return `${pattern} => ${wrap(bodyOut)}`
	}

	const modifiersObject = (): string =>
		`{ ${Object.entries(MODIFIERS)
			.map(([from, to]) => `${from}: ${to}`)
			.join(", ")} }`

	/** foldkit's `(key, modifiers)` second parameter as payload bindings, rewriting `m.shiftKey`. */
	const modifierBindings = (
		param: Node,
		body: string,
	): Readonly<{ bindings: ReadonlyArray<string>; body: string }> | undefined => {
		const name = nameOf(param)
		if (name !== undefined) {
			const used = new Set<string>()
			const rewritten = body.replace(
				new RegExp(`\\b${name}\\.(shiftKey|ctrlKey|altKey|metaKey)\\b`, "g"),
				(_, key: string) => {
					const to = lookup(MODIFIERS, key) ?? key
					used.add(to)
					return to
				},
			)
			if (new RegExp(`\\b${name}\\b`).test(rewritten)) return undefined
			return { bindings: [...used], body: rewritten }
		}
		if (param.type !== "ObjectPattern") return undefined
		const bindings: Array<string> = []
		for (const property of list(param, "properties")) {
			const key = nameOf(field(property, "key"))
			const local = nameOf(field(property, "value"))
			const to = key === undefined ? undefined : lookup(MODIFIERS, key)
			if (to === undefined || local === undefined) return undefined
			bindings.push(local === to ? to : `${to}: ${local}`)
		}
		return { bindings, body }
	}

	// ---------------------------------------------------------------- elements

	const chain = (base: string, steps: ReadonlyArray<Step>): string => {
		let out = base
		for (const step of steps) {
			if (step.kind === "todo") out += todo(step.reason)
			else out += `.${step.name}(${step.args})`
		}
		return out
	}

	/** The children argument as `.children(...)` arguments: array items spread, `...xs` as `xs`. */
	const childArgs = (node: Node | undefined): ReadonlyArray<string> => {
		if (node === undefined) return []
		if (node.type !== "ArrayExpression") return [print(node)]
		return list(node, "elements").map((item) =>
			item.type === "SpreadElement" ? printOr(field(item, "argument"), item) : print(item),
		)
	}

	const printOr = (node: Node | undefined, fallback: Node): string =>
		node === undefined ? print(fallback) : print(node)

	/** `h.tag(attrs?, children?)` (and `h.keyed("tag")(key, attrs, children)`). */
	const element = (
		tag: string,
		builder: string,
		args: ReadonlyArray<Node>,
		key: Node | undefined,
	): string => {
		const [attrs, kids] = args
		const steps: Array<Step> = []
		if (key !== undefined) steps.push({ kind: "call", name: "key", args: print(key) })
		if (attrs !== undefined) {
			if (attrs.type === "ArrayExpression") steps.push(...attributeSteps(list(attrs, "elements")))
			else
				steps.push({
					kind: "todo",
					reason: `attributes \`${slice(attrs)}\` are not a literal list; chain them by hand`,
				})
		}
		const children = childArgs(kids)
		const base = `${builder}.${tag}`
		if (steps.length === 0) return children.length === 0 ? base : `${base}(${children.join(", ")})`
		return chain(base, steps) + (children.length === 0 ? "" : `.children(${children.join(", ")})`)
	}

	// ---------------------------------------------------------------- kit helpers

	const kitEntryOf = (callee: Node | undefined): KitEntry | undefined => {
		const name = nameOf(callee)
		if (name === undefined) return undefined
		const imported = kitImports.get(name)
		if (imported === undefined) return undefined
		return kitEntry(imported.module, imported.imported)
	}

	/** An options object without its `attributes` (and the given keys), and those attributes' steps. */
	const splitOptions = (
		options: Node | undefined,
		drop: ReadonlyArray<string>,
	): Readonly<{
		text: string | undefined
		kept: ReadonlyArray<string>
		steps: Array<Step>
		taken: Map<string, Node>
	}> => {
		const taken = new Map<string, Node>()
		const keyOf = (property: Node): string | undefined =>
			property.type === "Property"
				? (nameOf(field(property, "key")) ?? stringValue(field(property, "key")))
				: undefined
		const properties =
			options !== undefined && options.type === "ObjectExpression" ? list(options, "properties") : []
		const touched = properties.some((property) => {
			const key = keyOf(property)
			return key !== undefined && (key === "attributes" || drop.includes(key))
		})
		if (options === undefined || !touched) {
			const whole = options === undefined ? undefined : print(options)
			return { text: whole, kept: whole === undefined ? [] : [`...${whole}`], steps: [], taken }
		}
		const kept: Array<string> = []
		const steps: Array<Step> = []
		for (const property of properties) {
			const key = keyOf(property)
			const value = field(property, "value")
			if (key === "attributes" && value !== undefined) {
				if (value.type === "ArrayExpression") steps.push(...attributeSteps(list(value, "elements")))
				else
					steps.push({
						kind: "todo",
						reason: `attributes \`${slice(value)}\` are not a literal list; chain them by hand`,
					})
				continue
			}
			if (key !== undefined && drop.includes(key) && value !== undefined) {
				taken.set(key, value)
				continue
			}
			kept.push(print(property))
		}
		return { text: kept.length === 0 ? "{}" : `{ ${kept.join(", ")} }`, kept, steps, taken }
	}

	const kitCall = (call: Node, entry: KitEntry, name: string): string => {
		const args = list(call, "arguments")
		const h = args[0] === undefined ? "h" : print(args[0])
		const rest = args.slice(1)
		const printArgs = (nodes: ReadonlyArray<Node | undefined>): string =>
			nodes
				.filter((node): node is Node => node !== undefined)
				.map(print)
				.join(", ")
		const withKids = (head: string, kids: Node | undefined, steps: ReadonlyArray<Step>): string => {
			const children = childArgs(kids)
			return chain(head, steps) + (children.length === 0 ? "" : `.children(${children.join(", ")})`)
		}
		const port = (): string => usePort(entry)
		/** A trailing `attributes` argument's steps: a literal list chains, anything else is a TODO. */
		const attrsArg = (node: Node | undefined): Array<Step> => {
			if (node === undefined) return []
			if (node.type === "ArrayExpression") return attributeSteps(list(node, "elements"))
			return [
				{
					kind: "todo",
					reason: `attributes \`${slice(node)}\` are not a literal list; chain them by hand`,
				},
			]
		}
		/** The options for the port, its click (when the entry takes one) moved onto `.on("click", ...)`. */
		const optionsFor = (
			node: Node | undefined,
		): Readonly<{ port: string; text: string | undefined; steps: ReadonlyArray<Step> }> => {
			const click = entry.click
			if (click === undefined) {
				const split = splitOptions(node, [])
				return { port: port(), text: split.text, steps: split.steps }
			}
			const key = click.key ?? "onClick"
			// Options held in a variable cannot be split: their click would be lost silently.
			if (node !== undefined && node.type !== "ObjectExpression" && !isUndefined(node))
				return {
					port: port(),
					text: print(node),
					steps: [
						{
							kind: "todo",
							reason: `${name} options \`${slice(node)}\` are not a literal: move its \`${key}\` to \`.on("click", ...)\` by hand`,
						},
					],
				}
			const split = splitOptions(node, [key, "clickOptions", "stopPropagation"])
			const handler = split.taken.get(key)
			// A spread may carry the click: it cannot be moved onto `.on("click", ...)` from here.
			const hasSpread =
				node !== undefined &&
				node.type === "ObjectExpression" &&
				list(node, "properties").some((property) => property.type === "SpreadElement")
			if (handler === undefined && hasSpread)
				return {
					port: port(),
					text: print(node),
					steps: [
						{
							kind: "todo",
							reason: `${name} options \`${slice(node)}\` spread another object: if it holds \`${key}\`, move it to \`.on("click", ...)\` by hand`,
						},
					],
				}
			const clickOptions = split.taken.get("clickOptions")
			const stopPropagation = split.taken.get("stopPropagation")
			const steps: Array<Step> = [...split.steps]
			// Effect UI gives a click only to the innermost element with a handler: nothing to stop.
			const bubbled =
				stopPropagation === undefined
					? click.bubbledByDefault === true && handler !== undefined
					: !isLiteralTrue(stopPropagation)
			if (bubbled && stopPropagation === undefined)
				steps.push({
					kind: "todo",
					reason: `${name} let its click reach the element around it (no \`stopPropagation: true\`); Effect UI gives it to this control only, so move any outer action here by hand`,
				})
			if (stopPropagation !== undefined && bubbled)
				steps.push({
					kind: "todo",
					reason: `${name} stopPropagation \`${slice(stopPropagation)}\` dropped: Effect UI never lets a click reach an outer handler, so check the outer element's behaviour`,
				})
			if (handler !== undefined)
				steps.push({ kind: "call", name: "on", args: `"click", ${print(handler)}` })
			if (clickOptions !== undefined)
				steps.push({
					kind: "todo",
					reason: `${name} clickOptions \`${slice(clickOptions)}\` dropped: pass them to \`.on\` by hand`,
				})
			const set = handler === undefined ? undefined : click.set
			return {
				port:
					handler !== undefined && click.port !== undefined
						? usePort({ ...entry, port: click.port })
						: port(),
				text: set === undefined ? split.text : `{ ${[...split.kept, set].join(", ")} }`,
				steps: order(steps),
			}
		}
		const className = (node: Node | undefined): string =>
			node === undefined || isUndefined(node) ? "" : `, ${print(node)}`
		switch (entry.lowering) {
			case "optsKidsArg": {
				const options = optionsFor(rest[0])
				const kids = rest[1] === undefined ? "[]" : print(rest[1])
				return chain(`${options.port}(${h}, ${options.text ?? "{}"}, ${kids})`, options.steps)
			}
			case "optsChain": {
				const options = optionsFor(rest[0])
				const opts = options.text === undefined || options.text === "{}" ? "" : `, ${options.text}`
				return withKids(`${options.port}(${h}${opts})`, rest[1], options.steps)
			}
			case "optsAttrs": {
				const options = optionsFor(rest[0])
				const opts = options.text === undefined || options.text === "{}" ? "" : `, ${options.text}`
				return chain(`${options.port}(${h}${opts})`, order([...options.steps, ...attrsArg(rest[1])]))
			}
			case "kidsOpts": {
				const options = optionsFor(rest[1])
				const opts = options.text === undefined || options.text === "{}" ? "" : `, ${options.text}`
				return withKids(`${options.port}(${h}${opts})`, rest[0], options.steps)
			}
			case "kidsClass": {
				// Without attributes an explicit `undefined` class stays, as before.
				const cls =
					rest[1] === undefined || (rest[2] !== undefined && isUndefined(rest[1]))
						? ""
						: `, ${print(rest[1])}`
				return withKids(`${port()}(${h}${cls})`, rest[0], attrsArg(rest[2]))
			}
			case "kidsArgClass": {
				const kids = rest[0] === undefined ? "[]" : print(rest[0])
				return chain(`${port()}(${h}, ${kids}${className(rest[1])})`, attrsArg(rest[2]))
			}
			case "kidsRest": {
				const args = rest.slice(1).map(print)
				return withKids(`${port()}(${[h, ...args].join(", ")})`, rest[0], [])
			}
			case "classKids": {
				const className = rest[0] === undefined || isUndefined(rest[0]) ? "" : `, ${print(rest[0])}`
				return withKids(`${port()}(${h}${className})`, rest[1], [])
			}
			case "labelKidsClass": {
				const cls =
					rest[2] === undefined || (rest[3] !== undefined && isUndefined(rest[2]))
						? ""
						: `, ${print(rest[2])}`
				return withKids(`${port()}(${h}, ${printArgs([rest[0]])}${cls})`, rest[1], attrsArg(rest[3]))
			}
			case "pairKidsClass": {
				const cls = rest[3] === undefined || isUndefined(rest[3]) ? "" : `, ${print(rest[3])}`
				return withKids(`${port()}(${h}, ${printArgs([rest[0], rest[1]])}${cls})`, rest[2], [])
			}
			case "skeleton": {
				const keys = ["className", "style", "as"]
				const parts = rest
					.map((node, index) =>
						isUndefined(node) ? undefined : `${keys[index] ?? "extra"}: ${print(node)}`,
					)
					.filter((part): part is string => part !== undefined)
				return `${port()}(${h}${parts.length === 0 ? "" : `, { ${parts.join(", ")} }`})`
			}
			case "badge": {
				const split = splitOptions(rest[0], ["onClick", "href", "clickOptions"])
				const onClick = split.taken.get("onClick")
				const href = split.taken.get("href")
				const clickOptions = split.taken.get("clickOptions")
				const variant: KitEntry =
					href !== undefined
						? { ...entry, port: "BadgeLink" }
						: onClick !== undefined
							? { ...entry, port: "BadgeButton" }
							: entry
				const steps: Array<Step> = [...split.steps]
				const fields = href === undefined ? split.kept : [...split.kept, `href: ${print(href)}`]
				const opts =
					fields.length === 0
						? ""
						: href === undefined
							? `, ${split.text ?? "{}"}`
							: `, { ${fields.join(", ")} }`
				if (onClick !== undefined)
					steps.push({ kind: "call", name: "on", args: `"click", ${print(onClick)}` })
				if (clickOptions !== undefined)
					steps.push({
						kind: "todo",
						reason: `badge clickOptions \`${slice(clickOptions)}\` dropped`,
					})
				return withKids(`${usePort(variant)}(${h}${opts})`, rest[1], order(steps))
			}
			case "trigger":
				return `${port()}(${printArgs(rest)})${todo(`${name} returns an attrs record now: use it as \`.attrs(${entry.port}(...))\``)}`
			case "same": {
				const head = rest.slice(0, -1).map(print)
				const split = splitOptions(rest.at(-1), [])
				const last = split.text === undefined ? [] : [split.text]
				const base = `${port()}(${[h, ...head, ...last].join(", ")})`
				if (split.steps.length === 0) return base
				if (!entry.builder)
					return (
						base +
						todo(
							`${entry.port} does not return a builder: attributes \`${name}(..., { attributes })\` need a home`,
						)
					)
				return chain(base, split.steps)
			}
		}
	}

	// ---------------------------------------------------------------- types

	const typeRewrite = (node: Node): string | undefined => {
		if (node.type !== "TSTypeReference") return undefined
		const name = nameOf(field(node, "typeName"))
		const imported = name === undefined ? undefined : htmlTypeNames.get(name)
		if (imported === "HtmlBuilder") {
			const params = field(node, "typeArguments")
			return `Html.H${params === undefined ? "<unknown>" : print(params)}`
		}
		if (imported === "Html") return messageType === undefined ? undefined : `View.Content<${messageType}>`
		return undefined
	}

	/** A function's `: Html` return type: dropped, so the port's builder type comes through. */
	const isHtmlReturn = (node: Node): boolean => {
		const annotation = field(node, "typeAnnotation")
		if (annotation === undefined) return false
		const names = typeNamesIn(annotation)
		return (
			names.length > 0 && names.every((name) => name === "null" || htmlTypeNames.get(name) === "Html")
		)
	}

	// ---------------------------------------------------------------- dispatch

	const rewrite = (node: Node): string | undefined => {
		if (node.type === "CallExpression") return rewriteCall(node)
		if (node.type === "MemberExpression") {
			const path = memberPath(node)
			if (path !== undefined && builders.has(path[0]) && path[1] === "empty") return "null"
			return undefined
		}
		if (node.type === "TSTypeReference") return typeRewrite(node)
		if (
			(node.type === "ArrowFunctionExpression" ||
				node.type === "FunctionDeclaration" ||
				node.type === "FunctionExpression") &&
			field(node, "returnType") !== undefined
		) {
			const returnType = field(node, "returnType")
			if (returnType !== undefined && isHtmlReturn(returnType))
				return splice(node, (child) => child === returnType)
		}
		return undefined
	}

	const rewriteCall = (call: Node): string | undefined => {
		const callee = field(call, "callee")
		if (callee === undefined) return undefined
		const args = list(call, "arguments")
		const path = memberPath(callee)
		// h.tag(attrs, children)
		if (path !== undefined && builders.has(path[0]) && /^[a-z]/.test(path[1]) && !NON_TAGS.has(path[1]))
			return element(path[1], path[0], args, undefined)
		if (path !== undefined && builders.has(path[0]) && path[1] === "submodel") {
			// A kit view embedded as a submodel (`view: PieChart.view`) has its own note.
			const view = memberPath(propertyValue(args[0], "view"))
			const module = view === undefined ? undefined : kitNamespaces.get(view[0])
			return (
				splice(call) +
				todo(
					(module === undefined || view === undefined
						? undefined
						: lookup(COMPONENT_PORTS, `${module}.${view[1]}`)) ??
						"h.submodel: the child becomes an Effect UI component, mounted with its props and onEmit",
				)
			)
		}
		// h.keyed("li")(key, attrs, children)
		if (callee.type === "CallExpression") {
			const inner = memberPath(field(callee, "callee"))
			const tag = stringValue(list(callee, "arguments")[0])
			if (inner !== undefined && builders.has(inner[0]) && inner[1] === "keyed" && tag !== undefined)
				return element(tag, inner[0], args.slice(1), args[0])
		}
		// a stray h.Attribute(...) outside an element's list
		if (path !== undefined && builders.has(path[0]) && /^[A-Z]/.test(path[1]) && unported > 0)
			return splice(call)
		if (path !== undefined && builders.has(path[0]) && /^[A-Z]/.test(path[1]))
			return (
				splice(call) +
				todo(`h.${path[1]} outside an element's attribute list: move it onto the element's chain`)
			)
		// kit helpers
		const name = nameOf(callee)
		if (name !== undefined) {
			const imported = kitImports.get(name)
			const entry = kitEntryOf(callee)
			if (entry !== undefined && entry.lowering !== "trigger") return kitCall(call, entry, name)
			if (entry !== undefined) {
				if (isBuilder(args[0])) return kitCall(call, entry, name)
				return undefined
			}
			if (imported !== undefined && isBuilder(args[0])) {
				const component = lookup(COMPONENT_PORTS, imported.imported)
				const reason =
					component ??
					`no Effect UI kit port of \`${imported.imported}\` (${imported.module}) yet: port it to the kit first`
				unported += 1
				const inner = splice(call)
				unported -= 1
				return inner + todo(reason)
			}
		}
		// Kit.helper(h, ...) through a namespace import
		const namespace = path === undefined ? undefined : kitNamespaces.get(path[0])
		if (path !== undefined && namespace !== undefined && isBuilder(args[0])) {
			const entry = kitEntry(namespace, path[1])
			if (entry !== undefined && entry.lowering !== "trigger") return kitCall(call, entry, path[1])
			const stateful = path[1] === "view" || hasProperty(args[1], "toParentMessage")
			if (stateful)
				return (
					slice(call) +
					todo(
						lookup(COMPONENT_PORTS, `${namespace}.view`) ??
							`\`${path[0]}.${path[1]}\` is a stateful Foldkit submodel view: mount its Effect UI component (props, onEmit) instead`,
					)
				)
			unported += 1
			const inner = splice(call)
			unported -= 1
			return (
				inner +
				todo(`no Effect UI kit port of \`${path[1]}\` (${namespace}) yet: port it to the kit first`)
			)
		}
		if (path !== undefined && path[0] === "Submodel" && path[1] === "defineView")
			return (
				todo(
					"Submodel.defineView: the page becomes an `Html.component(...)`; its view takes the component's helper",
				) + splice(call)
			)
		return undefined
	}

	let body = print(parsed.program)
	body = rewriteImports(body, {
		ports: portImports,
		needsOption,
		usesHtml: /\bHtml\.H\b/.test(body),
		usesView: /\bView\.Content\b/.test(body),
		htmlRewritten: messageType !== undefined,
	})
	const code = (options.header === false ? "" : HEADER) + body
	return { code, todos, parseErrors: parsed.errors }
}

const hasProperty = (node: Node | undefined, key: string): boolean =>
	node !== undefined &&
	node.type === "ObjectExpression" &&
	list(node, "properties").some((property) => nameOf(field(property, "key")) === key)

/** The value of an object literal's `key` property. */
const propertyValue = (node: Node | undefined, key: string): Node | undefined =>
	node === undefined || node.type !== "ObjectExpression"
		? undefined
		: (() => {
				const property = list(node, "properties").find(
					(candidate) => nameOf(field(candidate, "key")) === key,
				)
				return property === undefined ? undefined : field(property, "value")
			})()

/** `true` written out: oxc parses it as a boolean `Literal`. */
const isLiteralTrue = (node: Node): boolean => node.type === "Literal" && node["value"] === true

const isUndefined = (node: Node | undefined): boolean =>
	node !== undefined && node.type === "Identifier" && node["name"] === "undefined"

const unwrap = (node: Node | undefined): Node | undefined =>
	node !== undefined && node.type === "ParenthesizedExpression" ? unwrap(field(node, "expression")) : node

/** Type names in an annotation (`Html | null` is ["Html", "null"]). */
const typeNamesIn = (node: Node): ReadonlyArray<string> => {
	if (node.type === "TSTypeReference") {
		const name = nameOf(field(node, "typeName"))
		return name === undefined ? ["?"] : [name]
	}
	if (node.type === "TSNullKeyword") return ["null"]
	if (node.type === "TSUnionType") return list(node, "types").flatMap(typeNamesIn)
	if (node.type === "TSTypeAnnotation") {
		const inner = field(node, "typeAnnotation")
		return inner === undefined ? ["?"] : typeNamesIn(inner)
	}
	return ["?"]
}

/** The message type: the argument of the first `HtmlBuilder<X>` in the file. */
const findMessageType = (
	program: Node,
	source: string,
	htmlTypes: ReadonlyMap<string, string>,
): string | undefined => {
	let found: string | undefined
	const visit = (node: Node): void => {
		if (found !== undefined) return
		if (node.type === "TSTypeReference") {
			const name = nameOf(field(node, "typeName"))
			const params = field(node, "typeArguments")
			const first = params === undefined ? undefined : list(params, "params")[0]
			if (name !== undefined && htmlTypes.get(name) === "HtmlBuilder" && first !== undefined) {
				found = source.slice(first.start, first.end)
				return
			}
		}
		for (const child of childNodes(node)) visit(child)
	}
	visit(program)
	return found
}

// ---------------------------------------------------------------- imports

/** Names the code reads, outside imports: not property keys, member names or declarations' keys. */
const referencedNames = (program: Node): ReadonlySet<string> => {
	const names = new Set<string>()
	const visit = (node: Node): void => {
		if (node.type === "ImportDeclaration") return
		if (node.type === "Identifier" || node.type === "JSXIdentifier") {
			const name = nameOf(node)
			if (name !== undefined) names.add(name)
			return
		}
		for (const [key, value] of Object.entries(node)) {
			const skip =
				(node.type === "MemberExpression" && key === "property" && node["computed"] !== true) ||
				(node.type === "Property" &&
					key === "key" &&
					node["computed"] !== true &&
					node["shorthand"] !== true) ||
				(node.type === "TSPropertySignature" && key === "key" && node["computed"] !== true) ||
				(node.type === "TSQualifiedName" && key === "right")
			if (skip) continue
			const children = Array.isArray(value) ? value : [value]
			for (const child of children) if (isNode(child)) visit(child)
		}
	}
	visit(program)
	return names
}

type ImportPlan = Readonly<{
	ports: ReadonlyMap<string, ReadonlySet<string>>
	needsOption: boolean
	usesHtml: boolean
	usesView: boolean
	/** Every foldkit `Html` / `HtmlBuilder` type reference was rewritten. */
	htmlRewritten: boolean
}>

const REWRITTEN_SOURCES = (source: string): boolean =>
	source === "foldkit/html" || kitModuleOf(source) !== undefined

/**
 * Drops import names the rewritten code no longer uses (from foldkit/html and the Foldkit kit
 * modules only), then adds the ports, `Html`, `View` and `Option` imports it now needs.
 */
const rewriteImports = (code: string, plan: ImportPlan): string => {
	const parsed = parse("out.ts", code)
	const imports = list(parsed.program, "body").filter((node) => node.type === "ImportDeclaration")
	const references = referencedNames(parsed.program)
	const ported = new Set([...plan.ports.values()].flatMap((names) => [...names]))
	const used = (name: string, from: string): boolean => {
		if (from === "foldkit/html" && plan.htmlRewritten && (name === "Html" || name === "HtmlBuilder"))
			return false
		if (kitModuleOf(from) !== undefined && ported.has(name)) return false
		return references.has(name)
	}
	let out = code
	let effectImport: Node | undefined
	const edits: Array<Readonly<{ start: number; end: number; text: string }>> = []
	for (const node of imports) {
		const from = stringValue(field(node, "source")) ?? ""
		if (from === "effect") effectImport = node
		if (!REWRITTEN_SOURCES(from)) continue
		const specifiers = list(node, "specifiers")
		const kept = specifiers.filter((specifier) => {
			const local = nameOf(field(specifier, "local"))
			return local === undefined || used(local, from)
		})
		if (kept.length === specifiers.length) continue
		if (kept.length === 0) {
			const end = code[node.end] === "\n" ? node.end + 1 : node.end
			edits.push({ start: node.start, end, text: "" })
			continue
		}
		const isType = text(node, "importKind") === "type"
		const names = kept.map((specifier) => code.slice(specifier.start, specifier.end)).join(", ")
		edits.push({
			start: node.start,
			end: node.end,
			text: `import ${isType ? "type " : ""}{ ${names} } from ${quote(from)}`,
		})
	}
	const added: Array<string> = []
	if (plan.usesView && !/import type \{[^}]*\bView\b[^}]*\} from "@effect\/ui"/.test(code))
		added.push('import type { View } from "@effect/ui"')
	if (plan.usesHtml && !/import type \{[^}]*\bHtml\b[^}]*\} from "@effect\/ui\/html"/.test(code))
		added.push('import type { Html } from "@effect/ui/html"')
	for (const [module, names] of [...plan.ports.entries()].sort(([a], [b]) => a.localeCompare(b)))
		added.push(`import { ${[...names].sort().join(", ")} } from ${quote(module)}`)
	if (plan.needsOption) {
		const hasOption =
			effectImport !== undefined && /\bOption\b/.test(code.slice(effectImport.start, effectImport.end))
		if (!hasOption) {
			if (effectImport !== undefined && list(effectImport, "specifiers").length > 0) {
				const last = list(effectImport, "specifiers").at(-1)
				if (last !== undefined) edits.push({ start: last.end, end: last.end, text: ", Option" })
			} else added.push('import { Option } from "effect"')
		}
	}
	for (const edit of [...edits].sort((a, b) => b.start - a.start))
		out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
	if (added.length === 0) return out
	const reparsed = list(parse("out.ts", out).program, "body").filter(
		(node) => node.type === "ImportDeclaration",
	)
	const last = reparsed.at(-1)
	const at = last === undefined ? 0 : last.end
	return `${out.slice(0, at)}${last === undefined ? "" : "\n"}${added.join("\n")}${last === undefined ? "\n" : ""}${out.slice(at)}`
}
