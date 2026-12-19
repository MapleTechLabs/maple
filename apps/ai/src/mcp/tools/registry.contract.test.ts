/**
 * What every tool in the registry promises, checked across the whole catalog so a new tool cannot
 * opt out of the contract by being registered differently.
 */
import { describe, expect, it } from "vitest"
import { mapleToolCatalog, inputSchemaOf } from "./registry"
import { McpToolOutputs } from "@maple/domain/mcp-outputs"
import * as Policy from "@maple/domain/policy"
import { FEEDBACK_TOOL } from "./types"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { MCP_INSTRUCTIONS } from "../resources/instructions"
import * as Prompts from "../../chat/prompts"
import { diagnosisTool } from "../../chat/investigation"
import { proposeEditTool, replyTool } from "../../chat/reply"
import { recordFindingTool, reviewTool } from "../../chat/review/completion"
import { REVIEW_FILES } from "../../chat/review/fanout"

/** Every parameter name and enum value a tool publishes, at any depth. */
const vocabulary = (node: unknown, into: Set<string>): Set<string> => {
	if (Arr.isArray(node)) for (const item of node) vocabulary(item, into)
	if (!isRecord(node)) return into
	if (isRecord(node.properties)) for (const key of Rec.keys(node.properties)) into.add(key)
	if (Arr.isArray(node.enum)) for (const value of node.enum) if (typeof value === "string") into.add(value)
	for (const value of Rec.values(node)) vocabulary(value, into)
	return into
}

/** Parameter names that were retired for one spelling per concept. They live on only as aliases. */
const RETIRED_PARAMETERS = new Set(["service_name", "service_names", "since", "until", "timezone"])

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const properties = (
	schema: Readonly<Record<string, unknown>>,
): ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> =>
	isRecord(schema.properties)
		? Arr.flatMap(Rec.toEntries(schema.properties), ([name, value]) =>
				isRecord(value) ? [[name, value] as const] : [],
			)
		: []

describe("MCP tool catalog contract", () => {
	// The registry hides and refuses a tool whose permission the caller lacks, so a tool that changes
	// data must name what it changes: a read permission on one would open it to every reader.
	it("declares the permission every tool needs, and a change permission for every tool that changes data", () => {
		const READS: ReadonlyArray<Policy.Permission> = ["telemetry:read", "query:sql"]
		const undeclared = Arr.filter(mapleToolCatalog, (tool) => tool.permission === undefined)
		const openToAnyone = Arr.filter(mapleToolCatalog, (tool) => tool.permission === null)
		const writesBehindARead = Arr.filter(
			mapleToolCatalog,
			(tool) =>
				!tool.hints.readOnly && tool.permission !== null && Arr.contains(READS, tool.permission),
		)
		expect(Arr.map(undeclared, (tool) => tool.name)).toEqual([])
		expect(Arr.map(openToAnyone, (tool) => tool.name)).toEqual([FEEDBACK_TOOL])
		expect(Arr.map(writesBehindARead, (tool) => tool.name)).toEqual([])
	})

	// Directory listings (Claude's connector directory) reject tools without a title.
	it("gives every tool a distinct title", () => {
		const titles = Arr.map(mapleToolCatalog, (tool) => Str.trim(tool.title))
		expect(Arr.filter(titles, (title) => title === "")).toEqual([])
		expect(Arr.filter(titles, (title, index) => titles.indexOf(title) !== index)).toEqual([])
	})

	it("lists an output schema in the domain catalog only for a registered tool", () => {
		expect(Rec.keys(McpToolOutputs).sort()).toEqual(Arr.map(mapleToolCatalog, (tool) => tool.name).sort())
	})

	it("uses one spelling per concept and describes every parameter", () => {
		const offenders: Array<string> = []
		for (const tool of mapleToolCatalog) {
			for (const [name, property] of properties(inputSchemaOf(tool))) {
				if (RETIRED_PARAMETERS.has(name)) offenders.push(`${tool.name}.${name}: retired name`)
				if (typeof property.description !== "string" || Str.trim(property.description) === "") {
					offenders.push(`${tool.name}.${name}: no description`)
				}
			}
		}
		expect(offenders).toEqual([])
	})

	// A renamed or retired tool otherwise lives on in the guide and the system prompts, and the
	// model calls a name that no longer exists.
	it("names only tools that exist in the MCP guide and the agent prompts", () => {
		const tools = new Set([
			...Arr.map(mapleToolCatalog, (tool) => tool.name),
			...Arr.map(
				[diagnosisTool, proposeEditTool, recordFindingTool, replyTool, reviewTool],
				(tool) => tool.name,
			),
			REVIEW_FILES,
		])
		const verbs = new Set(Arr.map([...tools], (name) => name.split("_")[0]))
		const known = new Set(tools)
		for (const tool of mapleToolCatalog) vocabulary(inputSchemaOf(tool), known)
		const prose = [
			MCP_INSTRUCTIONS,
			...Arr.filter(Rec.values(Prompts), (value) => typeof value === "string"),
		]
		const unknown = new Set<string>()
		for (const text of prose) {
			for (const [word] of text.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) {
				if (verbs.has(word.split("_")[0]) && !known.has(word)) unknown.add(word)
			}
		}
		expect([...unknown].sort()).toEqual([])
	})
})
