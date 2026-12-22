/**
 * What a caller of Maple's MCP tool registry sees from outside it: a tool's advertised shape, the
 * key on its chat UI payload, and the failure any surface can provoke by naming an unknown tool.
 */
import { Schema } from "effect"

/** The key that marks a tool's typed output as the chat UI's payload: `{ __maple_ui: true, tool, data }`. */
export const TOOL_UI_MARKER = "__maple_ui"

/** MCP tool annotations, spelled as the protocol spells them. */
export interface McpToolAnnotations {
	readonly title: string
	readonly readOnlyHint: boolean
	readonly destructiveHint: boolean
	readonly idempotentHint: boolean
	readonly openWorldHint: boolean
}

export interface McpToolDescriptor {
	readonly name: string
	readonly title: string
	readonly description: string
	readonly inputSchema: Record<string, unknown>
	/** The JSON Schema `structuredContent` conforms to. */
	readonly outputSchema?: Record<string, unknown>
	readonly annotations?: McpToolAnnotations
	/** UI resource for MCP Apps hosts, including the legacy key for older hosts. */
	readonly _meta?: {
		readonly ui: { readonly resourceUri: string }
		readonly "ui/resourceUri": string
	}
}

export class McpToolNotFoundError extends Schema.TaggedError<McpToolNotFoundError>()(
	"@maple/mcp/ToolNotFoundError",
	{
		toolName: Schema.String,
		message: Schema.String,
	},
) {}
