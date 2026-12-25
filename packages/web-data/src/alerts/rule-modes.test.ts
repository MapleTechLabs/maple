import { parseWhereClause } from "@maple/domain/where-clause"
import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { defaultRuleForm } from "./form-utils"
import { builtinToQueryDraft, isScopeUnwritable } from "./rule-modes"

it.each([
	["no scope", {}, false],
	["names with one quote kind", { serviceNames: [`say "hi"`], environments: ["it's"] }, false],
	["a service with both", { serviceNames: [`api "blue" 'east'`] }, true],
	["two services with one kind each", { serviceNames: [`say "hi"`, "it's"] }, true],
	["two environments with one kind each", { environments: [`say "hi"`, "it's"] }, true],
	["an excluded service with both", { excludeServiceNames: [`api "blue" 'east'`] }, true],
	["excluded services with one kind each", { excludeServiceNames: [`say "hi"`, "it's"] }, false],
])("an unwritable scope is one whose query the parser rejects: %s", (_name, scope, expected) => {
	const form = { ...defaultRuleForm(), ...scope }
	expect(isScopeUnwritable(form)).toBe(expected)
	const { warnings } = parseWhereClause(builtinToQueryDraft(form).whereClause)
	expect(Arr.isReadonlyArrayNonEmpty(warnings)).toBe(expected)
})
