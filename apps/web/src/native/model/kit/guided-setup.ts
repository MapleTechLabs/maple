import { agentSetupPrompt } from "./onboard-skill"
import {
	type FrameworkId,
	fillSnippet,
	type SdkSnippet,
	type SnippetBlock,
	sdkSnippets,
} from "./sdk-snippets"
import { type DocsPage } from "./docs"
import type { Lang } from "@maple/views/lib/highlight"
import { ingestUrl } from "../../../platform/ingest-url"
import * as CopyButton from "@maple/views/ui/copy-button.helpers"
import { type IconName } from "@maple/views/ui/icon.helpers"
import { Array as Arr, Option } from "effect"

// The SDK setup guide: the stack picker, then the Install / Instrument / coding-agent tabs filled in
// with the org's ingest keys.

export const FRAMEWORK_ICONS = {
	nodejs: "FrameworkNodejsIcon",
	nextjs: "FrameworkNextjsIcon",
	browser: "GlobeIcon",
	python: "FrameworkPythonIcon",
	go: "FrameworkGoIcon",
	java: "OpenjdkIcon",
	dotnet: "CsharpIcon",
	laravel: "LaravelIcon",
	ruby: "RubyIcon",
	rust: "RustIcon",
	deno: "DenoIcon",
	effect: "FrameworkEffectIcon",
	otel: "FrameworkOpenTelemetryIcon",
} as const satisfies { readonly [Id in FrameworkId]: IconName }

/** The guide each snippet's Instrument tab links to. */
export const FRAMEWORK_DOCS = {
	nodejs: { label: "Node.js", page: "nodejsGuide" },
	nextjs: { label: "Next.js", page: "nextjsGuide" },
	browser: { label: "Browser SDK", page: "browserSdk" },
	python: { label: "Python", page: "pythonGuide" },
	go: { label: "Go", page: "goGuide" },
	java: { label: "Java", page: "javaGuide" },
	dotnet: { label: ".NET", page: "dotnetGuide" },
	laravel: { label: "Laravel", page: "laravelGuide" },
	ruby: { label: "Ruby", page: "rubyGuide" },
	rust: { label: "Rust", page: "rustGuide" },
	deno: { label: "OpenTelemetry", page: "instrumentation" },
	effect: { label: "Effect", page: "effectSdk" },
	otel: { label: "OpenTelemetry", page: "instrumentation" },
} as const satisfies { readonly [Id in FrameworkId]: InstructionsDocs }

/** The org's ingest keys as far as the viewer can read them; `null` where a key could not be read. */
export type SetupKeys = Readonly<{ privateKey: string | null; publicKey: string | null }>

export const NO_KEYS: SetupKeys = { privateKey: null, publicKey: null }

/**
 * The key a snippet carries: browser code gets the public key; server code the private one, or the
 * public one when the viewer cannot read the private key (it sends from servers too).
 */
export const keyFor = (snippet: Pick<SdkSnippet, "key">, keys: SetupKeys): string | null =>
	snippet.key === "public" ? keys.publicKey : (keys.privateKey ?? keys.publicKey)

/** One code block of the Instrument tab, filled in. */
export type SetupBlock = Readonly<{ id: "env" | "instrument"; label: string; lang: Lang; code: string }>

/** The Instrument tab's blocks for `framework`: where the key goes, then what starts sending. */
export const setupBlocks = (framework: string, keys: SetupKeys): ReadonlyArray<SetupBlock> =>
	Option.match(
		Arr.findFirst(sdkSnippets, (entry) => entry.language === framework),
		{
			onNone: () => [],
			onSome: (snippet) => {
				const key = keyFor(snippet, keys) ?? "<your-ingest-key>"
				const fill = (block: SnippetBlock, id: SetupBlock["id"]): SetupBlock => ({
					id,
					label: block.label,
					lang: block.lang,
					code: fillSnippet(block.code, ingestUrl, key),
				})
				return [
					...(snippet.env === null ? [] : [fill(snippet.env, "env")]),
					fill(snippet.code, "instrument"),
				]
			},
		},
	)

/** The key a server snippet gets. */
export const serverKey = (keys: SetupKeys): string | null => keyFor({ key: "private" }, keys)

export const SETUP_TAB_ICONS = {
	install: "DownloadIcon",
	instrument: "CodeIcon",
	agent: "SquareTerminalIcon",
} as const satisfies { readonly [Value in (typeof SETUP_TAB_VALUES)[number]]: IconName }

export const isSetupTab = (value: string): value is (typeof SETUP_TAB_VALUES)[number] =>
	Arr.some(SETUP_TAB_VALUES, (tab) => tab === value)

export const PACKAGE_MANAGERS = [
	{ id: "npm", command: "npm install" },
	{ id: "yarn", command: "yarn add" },
	{ id: "pnpm", command: "pnpm add" },
	{ id: "bun", command: "bun add" },
] as const

export const SETUP_TAB_VALUES = ["install", "instrument", "agent"] as const

export const PACKAGE_TAB_VALUES = Arr.map(PACKAGE_MANAGERS, (pm) => pm.id)

export type InstructionsDocs = Readonly<{ label: string; page: DocsPage }>

/** The agent marks "Build with your agent" shows. */
export const AGENT_MARKS = [
	{ name: "ClaudeIcon", className: "text-brand-claude" },
	{ name: "OpenAiIcon", className: "text-foreground" },
	{ name: "CursorIcon", className: "text-foreground" },
] as const satisfies ReadonlyArray<Readonly<{ name: IconName; className: string }>>

/** The agent prompt button's label per copy status. */
export const AGENT_LABELS = {
	idle: "Build with your agent",
	copied: "Prompt copied",
	error: "Could not copy",
} as const satisfies Record<CopyButton.CopyStatus, string>

/**
 * The coding-agent setup prompt with the org's endpoint and public key, never the private one (the
 * prompt lands in an agent's context). Without a key the guide uses its `MAPLE_TEST` placeholder.
 */
export const setupAgentPrompt = (keys: SetupKeys): string => agentSetupPrompt(ingestUrl, keys.publicKey ?? "")

/** The copy-state key of the agent tab's Copy prompt button. */
export const AGENT_PROMPT_COPY = "agent-prompt"
