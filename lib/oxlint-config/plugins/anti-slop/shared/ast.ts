import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins"

export type RuntimeFunction = ESTree.ArrowFunctionExpression | ESTree.Function

const safetyCommentOwnerKinds = new Set([
	"ExpressionStatement",
	"PropertyDefinition",
	"ReturnStatement",
	"ThrowStatement",
	"VariableDeclaration",
])

export function resolveVariable(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier)
	while (scope !== null) {
		const variable = scope.set.get(identifier.name)
		if (variable !== undefined) return variable
		scope = scope.upper
	}
	return null
}

export function hasSafetyComment(sourceCode: SourceCode, node: ESTree.Node): boolean {
	let current: ESTree.Node = node
	while (true) {
		if (
			sourceCode
				.getCommentsBefore(current)
				.some((comment) => comment.end <= node.start && /\bSAFETY\s*:/u.test(comment.value))
		) {
			return true
		}
		const parent = current.parent
		if (safetyCommentOwnerKinds.has(current.type)) {
			return (
				parent !== null &&
				parent.type === "ExportNamedDeclaration" &&
				sourceCode
					.getCommentsBefore(parent)
					.some((comment) => comment.end <= node.start && /\bSAFETY\s*:/u.test(comment.value))
			)
		}
		if (parent === null || parent.type === "Program") return false
		current = parent
	}
}

export function parameterAnnotation(parameter: ESTree.ParamPattern): ESTree.TSTypeAnnotation | null | undefined {
	if (parameter.type === "TSParameterProperty") {
		return parameterAnnotation(parameter.parameter)
	}
	if (parameter.type === "RestElement") {
		return parameter.typeAnnotation ?? parameterAnnotation(parameter.argument)
	}
	if (parameter.type === "AssignmentPattern") {
		return parameter.typeAnnotation ?? parameter.left.typeAnnotation
	}
	return parameter.typeAnnotation
}

export function isRuntimeFunction(node: ESTree.Node): node is RuntimeFunction {
	return (
		node.type === "ArrowFunctionExpression" ||
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression"
	)
}

export function referencedAliasName(type: ESTree.TSType): string | null {
	if (type.type === "TSParenthesizedType") return referencedAliasName(type.typeAnnotation)
	if (type.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return null
	return type.typeArguments === null ||
		type.typeArguments === undefined ||
		type.typeArguments.params.length === 0
		? type.typeName.name
		: null
}

export function typeReferenceName(type: ESTree.TSTypeReference): string | null {
	return type.typeName.type === "Identifier" ? type.typeName.name : null
}
