/** The Cost page's states: a `/lab/cost` start, then what the viewer did that was not answered yet. */
import { Array as Arr, Schema } from "effect"

/** A click or edit after the start, left unanswered (a save in flight, a status being read). */
export type CostEdit =
	| Readonly<{ _tag: "Submit"; provider: "openrouter"; secret: string }>
	| Readonly<{ _tag: "ConfirmRemove" }>
	| Readonly<{ _tag: "OpenStep"; step: "vercel" | "planetscale" | "gcp" }>
	| Readonly<{ _tag: "AddGithub" }>
	| Readonly<{ _tag: "LinkSave" }>
	| Readonly<{ _tag: "LinkSaveFailed"; message: string }>
	| Readonly<{ _tag: "Reloading" }>

/** An answer the lab does not give, written over the start. */
export type CostAnswer =
	| Readonly<{ _tag: "SourcesFailed" }>
	| Readonly<{ _tag: "GrantsUnread" }>
	| Readonly<{
			_tag: "Vercel"
			status: Readonly<{ hasTeam: boolean; authFailed: boolean; added: boolean }> | "failed"
	  }>
	| Readonly<{ _tag: "PlanetScale"; status: Readonly<{ invoiceAccess: boolean; added: boolean }> }>

export type CostState = Readonly<{
	start: CostStart
	answers?: ReadonlyArray<CostAnswer>
	edits?: ReadonlyArray<CostEdit>
}>

/** Where a state starts, as `/lab/cost?state=` names it. */
export const CostStart = Schema.Literals([
	"populated",
	"filtered",
	"sources",
	"onramp",
	"pending",
	"error",
	"empty-window",
	"two-currencies",
	"loading",
	"by-provider",
	"cloudflare",
	"by-resource",
	"by-service",
	"link-service",
	"change-link",
	"add-source",
	"add-source-search",
	"add-source-no-match",
	"request-provider",
	"add-openrouter",
	"key-refused",
	"replace-key",
	"remove-source",
	"add-cloudflare",
	"token-refused",
	"token-too-broad",
	"replace-token",
	"remove-cloudflare",
	"model-vendors",
	"add-anthropic",
	"add-openai",
	"openai-no-spend",
	"add-morph",
	"morph-refused",
	"add-github",
	"github-refused",
	"github-none",
	"github-reading",
	"github-unread",
	"remove-github",
	"add-vercel",
	"vercel-not-connected",
	"vercel-refused",
	"remove-vercel",
	"add-planetscale",
	"planetscale-reconnect",
	"planetscale-not-connected",
	"planetscale-refused",
	"add-gcp",
	"gcp-filled",
	"gcp-pick",
	"gcp-not-connected",
	"gcp-refused",
	"remove-planetscale",
	"member",
	"member-onramp",
])
export type CostStart = typeof CostStart.Type

export const COST_STATES: ReadonlyArray<readonly [string, CostState]> = [
	...Arr.map(CostStart.literals, (start) => [start, { start }] as const),
	["grants-unread", { start: "populated", answers: [{ _tag: "GrantsUnread" }] }],
	["onramp-grants-unread", { start: "onramp", answers: [{ _tag: "GrantsUnread" }] }],
	["sources-failed", { start: "loading", answers: [{ _tag: "SourcesFailed" }] }],
	["reloading", { start: "populated", edits: [{ _tag: "Reloading" }] }],
	[
		"saving-key",
		{
			start: "add-openrouter",
			edits: [{ _tag: "Submit", provider: "openrouter", secret: "sk-or-v1-abc" }],
		},
	],
	["removing", { start: "remove-source", edits: [{ _tag: "ConfirmRemove" }] }],
	["github-adding", { start: "add-github", edits: [{ _tag: "AddGithub" }] }],
	["vercel-reading", { start: "add-source", edits: [{ _tag: "OpenStep", step: "vercel" }] }],
	["planetscale-reading", { start: "add-source", edits: [{ _tag: "OpenStep", step: "planetscale" }] }],
	["gcp-reading", { start: "add-source", edits: [{ _tag: "OpenStep", step: "gcp" }] }],
	[
		"vercel-token-rejected",
		{
			start: "add-vercel",
			answers: [{ _tag: "Vercel", status: { hasTeam: true, authFailed: true, added: false } }],
		},
	],
	[
		"vercel-added",
		{
			start: "add-vercel",
			answers: [{ _tag: "Vercel", status: { hasTeam: true, authFailed: false, added: true } }],
		},
	],
	[
		"vercel-added-rejected",
		{
			start: "add-vercel",
			answers: [{ _tag: "Vercel", status: { hasTeam: true, authFailed: true, added: true } }],
		},
	],
	[
		"vercel-failed",
		{
			start: "add-source",
			edits: [{ _tag: "OpenStep", step: "vercel" }],
			answers: [{ _tag: "Vercel", status: "failed" }],
		},
	],
	[
		"planetscale-added",
		{
			start: "add-planetscale",
			answers: [{ _tag: "PlanetScale", status: { invoiceAccess: false, added: true } }],
		},
	],
	["link-saving", { start: "link-service", edits: [{ _tag: "LinkSave" }] }],
	[
		"link-failed",
		{
			start: "link-service",
			edits: [
				{ _tag: "LinkSave" },
				{ _tag: "LinkSaveFailed", message: "The link could not be saved." },
			],
		},
	],
]
