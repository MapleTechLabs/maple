import type { McpToolSurface } from "@maple/domain/mcp-manifest"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { Context, Random, Number as Num, Effect, Array as Arr, Option } from "effect"
import { MCP_TOOL_MODULES } from "../tool-modules.generated"
import { surfaceAdmits } from "./types"
import { collectToolDefinitions, type McpToolLookup, type McpToolModule } from "./registry-core"

const liveRandom = Context.get(Context.empty(), Random.Random)

const modulesByName: ReadonlyMap<string, McpToolModule> = new Map(
	Arr.map(MCP_TOOL_MODULES, (entry) => [entry.name, entry]),
)

/** Registered tools only, in catalog order; aliases resolve through them. */
const registeredModules = Arr.filter(MCP_TOOL_MODULES, (entry) => entry.name === entry.tool)

/** A tool's human title ("Search Repository Checkout"), or undefined for a name outside the registry. */
export const mcpToolTitle = (name: string): string | undefined => {
	const entry = modulesByName.get(name)
	return entry !== undefined && entry.tool === name ? entry.title : undefined
}

/**
 * One of a tool's status phrases, at random, or undefined for a name outside the registry.
 * Read off the generated module map so chat turns never load the full tool registry.
 */
export const mcpToolPhrase = (name: string): string | undefined => {
	const entry = modulesByName.get(name)
	if (entry === undefined || entry.tool !== name) return undefined
	return entry.phrases[Math.floor(Num.multiply(liveRandom.nextDoubleUnsafe(), entry.phrases.length))]
}

/** Imports one tool's module and defines that tool alone, through the registry's `define`. */
const loadDefinition = (entry: McpToolModule) =>
	Effect.promise(entry.load).pipe(
		Effect.map((register) => collectToolDefinitions([register], (name) => name === entry.tool)[0]),
	)

/**
 * A lookup that imports a tool's module the first time a call names it, then keeps it. Built
 * once per executor: a cold `tools/call` pays for its own tool, not the whole registry.
 */
export const makeModuleToolLookup = Effect.gen(function* () {
	const cachedLoads = yield* Effect.forEach(registeredModules, (entry) =>
		// Waiters await a Promise so each resumes in its own request's I/O context; a failed import is retried.
		Effect.map(cachedRecoverable(loadDefinition(entry)), (load) => [entry.tool, load] as const),
	)
	const loaders = new Map(cachedLoads)
	const lookup: McpToolLookup = {
		find: (name) => {
			const entry = modulesByName.get(name)
			return (
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(entry), (entry) => loaders.get(entry.tool)),
				) ?? Effect.undefined
			)
		},
		namesFor: (surface: McpToolSurface) =>
			Arr.map(
				Arr.filter(registeredModules, (entry) =>
					surfaceAdmits(
						{ name: entry.tool, audience: entry.audience, hints: { readOnly: entry.readOnly } },
						surface,
					),
				),
				(entry) => entry.name,
			),
	}
	return lookup
})
