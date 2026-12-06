// Rules that used to be prose in agent instructions (the telemetry skill, the oracle instructions, now deleted).

const ENV_KEY = "deployment.environment"
const ENV_NAME_KEY = "deployment.environment.name"

// A map lookup of one key: `['deployment.environment']` in SQL text, or `x["deployment.environment"]`.
const sqlLookups = (text) => ({
	legacy: /\[\s*\\?['"]deployment\.environment\\?['"]\s*\]/.test(text),
	current: /\[\s*\\?['"]deployment\.environment\.name\\?['"]\s*\]/.test(text),
})

const DEPLOYMENT_ENV_MESSAGE =
	"Reads `{{key}}` without `{{other}}`. SDKs send one, the other or both, so a lone read drops environments: use `DEPLOYMENT_ENV_SQL` / `deploymentEnvExpr` (`@maple/domain/tinybird/semconv-renames`) in SQL, or read `.name` first and fall back to the legacy key."

const STATEMENTS = new Set([
	"ExpressionStatement",
	"VariableDeclaration",
	"ReturnStatement",
	"PropertyDefinition",
	"Property",
])

const statementOf = (node) => {
	let current = node.parent
	while (current && !STATEMENTS.has(current.type)) current = current.parent
	return current ?? node
}

const deploymentEnvPair = {
	meta: {
		type: "problem",
		docs: { description: "Read `deployment.environment.name` and `deployment.environment` together." },
		messages: { lone: DEPLOYMENT_ENV_MESSAGE },
	},
	create(context) {
		const checkText = (node, text) => {
			const { legacy, current } = sqlLookups(text)
			if (legacy === current) return
			const [key, other] = legacy ? [ENV_KEY, ENV_NAME_KEY] : [ENV_NAME_KEY, ENV_KEY]
			context.report({ node, messageId: "lone", data: { key, other } })
		}
		return {
			Literal(node) {
				if (typeof node.value === "string") checkText(node, node.value)
			},
			TemplateLiteral(node) {
				checkText(node, node.quasis.map((quasi) => quasi.value.raw).join("${}"))
			},
			MemberExpression(node) {
				if (!node.computed || node.property.type !== "Literal") return
				const key = node.property.value
				if (key !== ENV_KEY && key !== ENV_NAME_KEY) return
				// Writes are the SDKs' dual-emit; only reads must pair.
				if (node.parent?.type === "AssignmentExpression" && node.parent.left === node) return
				const other = key === ENV_KEY ? ENV_NAME_KEY : ENV_KEY
				const text = context.sourceCode.getText(statementOf(node))
				if (!text.includes(`"${other}"`) && !text.includes(`'${other}'`))
					context.report({ node, messageId: "lone", data: { key, other } })
			},
		}
	},
}

// SQL compares against the stored Title Case values; any other casing matches no row.
const STATUS_LITERAL = /StatusCode\s*(?:=|!=|<>)\s*\\?'(OK|ERROR|UNSET|ok|error|unset|SUCCESS|FAILED)\\?'/

const spanStatusTitleCase = {
	meta: {
		type: "problem",
		docs: { description: "Span status values are Title Case: `Ok`, `Error`, `Unset`." },
		messages: {
			casing: "`StatusCode` holds `Ok`, `Error` or `Unset` (Title Case); `{{value}}` matches no span.",
		},
	},
	create(context) {
		const checkText = (node, text) => {
			const match = STATUS_LITERAL.exec(text)
			if (match) context.report({ node, messageId: "casing", data: { value: match[1] } })
		}
		return {
			Literal(node) {
				if (typeof node.value === "string") checkText(node, node.value)
			},
			TemplateLiteral(node) {
				checkText(node, node.quasis.map((quasi) => quasi.value.raw).join("${}"))
			},
		}
	},
}

const TEST_FNS = new Set(["it", "test", "describe"])
const WEAKENING = new Set(["skip", "skipIf", "runIf", "fails", "todo", "only"])

const noWeakenedOracle = {
	meta: {
		type: "problem",
		docs: { description: "Oracle tests are never skipped, quarantined or focused." },
		messages: {
			weakened:
				"`{{fn}}.{{modifier}}` weakens an oracle. Fix production or propose a law change to the maintainers instead.",
		},
	},
	create(context) {
		return {
			MemberExpression(node) {
				if (node.computed || node.property.type !== "Identifier") return
				if (!WEAKENING.has(node.property.name)) return
				let root = node.object
				while (root.type === "MemberExpression") root = root.object
				if (root.type !== "Identifier" || !TEST_FNS.has(root.name)) return
				context.report({
					node,
					messageId: "weakened",
					data: { fn: root.name, modifier: node.property.name },
				})
			},
		}
	},
}

// Scenes type pending Commands already; a cast hides a wrong assertion. The eval that added this rule
// saw agents cast `s.pending[0].command` to read a Command's args.
const isKeyword = (node, type) => node?.type === type
const noSceneCast = {
	meta: {
		type: "problem",
		docs: { description: "No `as never`, `as any` or `as unknown as` in scene tests." },
		messages: {
			cast: "Don't cast in a scene test. Assert a pending Command with `s.expectExact(Command.make(args))`, settle it with `s.resolve(Command, message)`, and read the view through locators.",
		},
	},
	create(context) {
		return {
			TSAsExpression(node) {
				const annotation = node.typeAnnotation
				const doubleCast =
					node.expression.type === "TSAsExpression" &&
					isKeyword(node.expression.typeAnnotation, "TSUnknownKeyword")
				if (
					isKeyword(annotation, "TSNeverKeyword") ||
					isKeyword(annotation, "TSAnyKeyword") ||
					doubleCast
				)
					context.report({ node, messageId: "cast" })
			},
		}
	},
}

export const conventionRules = {
	"no-scene-cast": noSceneCast,
	"deployment-env-pair": deploymentEnvPair,
	"span-status-title-case": spanStatusTitleCase,
	"no-weakened-oracle": noWeakenedOracle,
}
