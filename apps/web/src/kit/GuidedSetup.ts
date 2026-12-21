import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { CopyButton, CopyButtonView } from "@maple/views/kit/CopyButton"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { docsUrl } from "./docs"
import {
	AGENT_PROMPT_COPY,
	FRAMEWORK_DOCS,
	FRAMEWORK_ICONS,
	type InstructionsDocs,
	isSetupTab,
	PACKAGE_MANAGERS,
	SETUP_TAB_ICONS,
	type SetupKeys,
	setupAgentPrompt,
	setupBlocks,
} from "./guided-setup"
import { REPLAY_BLOCK_CLASS } from "./replay-privacy"
import { type FrameworkId, sdkSnippets } from "./sdk-snippets"
import { CodeBlock } from "./CodeBlock"

// The SDK setup guide (Effect UI), as `page/kit/guided-setup`: the stack picker, then the Install /
// Instrument / coding-agent tabs filled in with the org's ingest keys. The parent keeps which tab
// is selected; each copy button owns its status.

const CHIP_CLASS =
	"flex items-center gap-1.5 border font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"

/** The first six stacks' marks in a row, the collapsed guide's hint at what it covers. */
export const FrameworkIconStrip = <M>(h: Html.H<M>) =>
	h.span
		.attrs({ class: "text-muted-foreground flex shrink-0 items-center gap-2", "aria-hidden": "true" })
		.children(
			Arr.map(Arr.take(sdkSnippets, 6), (snippet) =>
				Icon(h, FRAMEWORK_ICONS[snippet.language], { size: 14 }),
			),
		)

/** Pill chips (`compact`) or labelled cards under "Pick your stack". */
export const FrameworkPicker = <M>(
	h: Html.H<M>,
	options: Readonly<{ selected: string; compact: boolean; onSelect: (framework: FrameworkId) => M }>,
) => {
	const { compact, selected } = options
	const chips = h.div.class("flex flex-wrap gap-1.5").children(
		Arr.map(sdkSnippets, (snippet) => {
			const isActive = selected === snippet.language
			return h.button
				.key(snippet.language)
				.attrs({
					type: "button",
					class: cn(
						CHIP_CLASS,
						compact
							? "rounded-full px-2.5 py-1 font-mono text-2xs leading-3.5"
							: "rounded-lg px-3 py-2 text-xs gap-2",
						isActive
							? compact
								? "border-primary text-primary"
								: "border-primary bg-primary-a2 text-primary"
							: compact
								? "border-border text-muted-foreground hover:text-foreground active:text-foreground hover:border-border-strong active:border-border-strong"
								: "border-border hover:border-border-strong active:border-border-strong",
					),
				})
				.on("click", options.onSelect(snippet.language))
				.children(
					Icon(h, FRAMEWORK_ICONS[snippet.language], { size: compact ? 12 : 14 }),
					snippet.label,
				)
		}),
	)
	return compact
		? chips
		: h.div.class("space-y-2").children(Eyebrow(h, { variant: "label" }, ["Pick your stack"]), chips)
}

export type ConnectInstructionsOptions<M, R = never> = Readonly<{
	framework: string
	keys: SetupKeys
	/** The Install / Instrument / agent tab and the package manager tab shown. */
	setupTab: string
	packageTab: string
	onSetupTab: (value: string) => M
	onPackageTab: (value: string) => M
	/** `flush` drops the outer panel so the tabs sit directly in a parent card. */
	variant: "boxed" | "flush"
	/** The Instrument tab's guide; defaults to the framework's. */
	docs?: InstructionsDocs | undefined
	/** Base UI id bases of the setup and package manager tabs, unique per page (40 and 50 by default). */
	idBases?: Readonly<{ setup: number; packages: number }> | undefined
	/** A snippet's copy wrote the clipboard: the install command, or an instrument block. */
	onSnippetCopy?: ((snippet: "install" | "instrument") => M) | undefined
	/** The agent tab's prompt in place of the plain copy (quick start's hand-off with its run). */
	agentPrompt?: View.Content<M, R> | undefined
	/** Only Install and Instrument: the page draws the agent prompt on its own (quick start). */
	isManualOnly?: boolean | undefined
}>

const PackageManagerBlock = <M, R>(
	h: Html.H<M>,
	options: ConnectInstructionsOptions<M, R>,
	packages: ReadonlyArray<string>,
) =>
	TabsView(h, {
		key: "package-tabs",
		idBase: options.idBases?.packages ?? 50,
		values: Arr.map(PACKAGE_MANAGERS, (pm) => pm.id),
		selected: options.packageTab,
		onSelect: options.onPackageTab,
		labels: Arr.map(PACKAGE_MANAGERS, (pm) => pm.id),
		panel: (value) =>
			Option.match(
				Arr.findFirst(PACKAGE_MANAGERS, (entry) => entry.id === value),
				{
					onNone: () => undefined,
					onSome: (pm) => [
						CodeBlock(h, {
							code: `${pm.command} ${Arr.join(packages, " ")}`,
							language: "shell",
							copyKey: `install:${pm.id}`,
							onCopy: options.onSnippetCopy?.("install"),
						}),
					],
				},
			),
	})

export const AGENT_COPY =
	"Paste this into Claude Code, Codex or Cursor. Your agent follows Maple's setup guide: it maps every service in the repo, wires traces, logs and metrics, and checks that a real request reaches Maple."

const MISSING_KEY =
	"The prompt needs your ingest key, which has not loaded. Reload the page, or ask an admin for access to Ingestion settings."

/** The agent tab: the prompt and its copy button, disabled until the public key is read. */
const AgentPanel = <M, R>(
	h: Html.H<M>,
	options: ConnectInstructionsOptions<M, R>,
): ReadonlyArray<View.Content<M, R>> => {
	const { keys } = options
	if (options.agentPrompt !== undefined)
		return [
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(AGENT_COPY),
			options.agentPrompt,
		]
	const prompt = setupAgentPrompt(keys)
	const look = {
		label: "prompt",
		idleLabel: "Copy prompt",
		copiedLabel: "Prompt copied",
		variant: "default",
		size: "default",
		keepsFillInk: true,
		className: "w-full",
	} as const
	return [
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(AGENT_COPY),
		CodeBlock(h, { code: prompt, isPlain: true, className: REPLAY_BLOCK_CLASS }),
		keys.publicKey === null
			? CopyButtonView(h, { ...look, status: "idle" }).disabled(true)
			: CopyButton(h, { key: AGENT_PROMPT_COPY, props: { ...look, value: prompt } }),
		...(keys.publicKey === null
			? [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(MISSING_KEY)]
			: []),
	]
}

const DocsCard = <M>(h: Html.H<M>, docs: InstructionsDocs) =>
	h.a
		.attrs({
			class: "mt-3 flex items-center justify-between gap-3 rounded-md border border-border p-3 text-xs text-muted-foreground hover:border-border-strong active:border-border-strong hover:text-foreground active:text-foreground",
			href: docsUrl(docs.page),
			target: "_blank",
			rel: "noopener",
		})
		.children(
			h.span.children(
				h.span.class("text-foreground font-medium").children(`${docs.label} guide`),
				" for SDK setup, logs, metrics and sampling",
			),
			Icon(h, "ExternalLinkIcon", { size: 12 }),
		)

/** The setup instructions without credentials: Install / Instrument / coding-agent tabs. */
export const ConnectInstructions = <M, R = never>(
	h: Html.H<M>,
	options: ConnectInstructionsOptions<M, R>,
) => {
	const found = Arr.findFirst(sdkSnippets, (entry) => entry.language === options.framework)
	if (Option.isNone(found)) return null
	const snippet = found.value
	const isBoxed = options.variant === "boxed"
	const blocks = setupBlocks(snippet.language, options.keys)
	const install = snippet.install
	const docs = options.docs ?? FRAMEWORK_DOCS[snippet.language]
	const tabs = TabsView<M, R>(h, {
		key: "setup-tabs",
		idBase: options.idBases?.setup ?? 40,
		values: ["install", "instrument", ...(options.isManualOnly === true ? [] : ["agent"])],
		selected: options.setupTab,
		onSelect: options.onSetupTab,
		variant: "underline",
		labels: ["Install", "Instrument", ...(options.isManualOnly === true ? [] : ["Use my coding agent"])],
		className: "flex flex-col",
		listClassName: "h-9",
		tabClassName: "gap-2 max-sm:px-1.5",
		tabContent: (value, label) => [
			Icon(h, isSetupTab(value) ? SETUP_TAB_ICONS[value] : "CodeIcon", {
				size: 14,
				className: "max-sm:hidden",
			}),
			label,
		],
		wrapList: (list) =>
			h.div
				.class(cn("flex items-center justify-between gap-3 border-b", isBoxed ? "px-3" : "px-4"))
				.children(
					// On a phone the three tabs barely fit: they scroll rather than push the mark out.
					h.div.class("min-w-0 overflow-x-auto [scrollbar-width:none]").children(list),
					h.span
						.attrs({
							role: "img",
							"aria-label": "OpenTelemetry",
							title: "OpenTelemetry",
							class: "text-muted-foreground max-sm:hidden",
						})
						.children(Icon(h, "FrameworkOpenTelemetryIcon", { size: 16 })),
				),
		panelClassName: cn("overflow-auto mt-0", isBoxed ? "p-3" : "px-4 pt-3 pb-4"),
		panelClassNameFor: (value) => (value === "agent" ? "space-y-2" : undefined),
		panel: (value) => {
			if (value === "install")
				return [
					typeof install === "string"
						? CodeBlock(h, {
								code: install,
								language: "shell",
								copyKey: "install",
								onCopy: options.onSnippetCopy?.("install"),
							})
						: PackageManagerBlock(h, options, install.packages),
				]
			if (value === "instrument")
				return [
					...Arr.map(blocks, (entry, index) =>
						CodeBlock(h, {
							code: entry.code,
							language: entry.label,
							lang: entry.lang,
							className: cn(REPLAY_BLOCK_CLASS, index < Num.decrement(blocks.length) && "mb-3"),
							copyKey: entry.id,
							onCopy: options.onSnippetCopy?.("instrument"),
						}),
					),
					DocsCard(h, docs),
				]
			return AgentPanel<M, R>(h, options)
		},
	})
	return isBoxed ? Panel(h, {}).children(tabs) : h.div.children(tabs)
}
