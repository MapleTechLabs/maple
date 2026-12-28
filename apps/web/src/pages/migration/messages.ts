/** What happens on the migration page. */
import { MigrationId } from "@maple/primitives"
import { V2Migration, V2MigrationUpdateParams } from "@maple/domain/http/v2"
import { MigrationItemKind } from "@maple/domain/migration/model"
import { LoadFailure } from "@maple/views/data/load-failure"
import { afterCopyStatusHold } from "@maple/views/kit/copy-button.helpers"
import { Command, UiSchema } from "effect/ui"
import { Clock, Effect, Schema } from "effect"
import { ClipboardOutcome } from "../../kit/agent-handoff"

/** The button that asked for a prompt, so its own label says how the copy went. */
export const CopySource = Schema.Literals(["now", "menu", "review"])
export type CopySource = typeof CopySource.Type

export const ChangeKind = Schema.Literals([
	"history",
	"continue",
	"start",
	"resume",
	"merged",
	"skip_tool",
	"skip_service",
	"accept",
	"enable_alerts",
	"review",
	"finish",
	"stop",
])
export type ChangeKind = typeof ChangeKind.Type

/** The steps of the trail. Removing the old tools is an offer after the last one, not a step. */
export const TrailStep = Schema.Literals(["connect", "find", "live", "history", "check"])
export type TrailStep = typeof TrailStep.Type

/** A row of what the check found: a kind of item, or the imported history. */
export const ResultRow = Schema.Union([MigrationItemKind, Schema.Literal("history")])
export type ResultRow = typeof ResultRow.Type

/** Items that differ for one reason: a person decides about them at once. */
export const Difference = Schema.Struct({
	kind: MigrationItemKind,
	/** The agent's words for it, or null when it gave none. */
	note: Schema.NullOr(Schema.String),
})
export type Difference = typeof Difference.Type

/** What asks first, since the page can't take it back. */
export const MigrationConfirm = Schema.Union([
	Schema.TaggedStruct("Stop", {}),
	Schema.TaggedStruct("SkipTool", { tool: Schema.String, name: Schema.String }),
	Schema.TaggedStruct("SkipService", { service: Schema.String }),
])
export type MigrationConfirm = typeof MigrationConfirm.Type

/** Copying a prompt with a new code, on this page and in the onboarding. */
const PROMPT_MESSAGES = {
	ClickedCopy: { source: CopySource, sentence: Schema.String },
	SettledPrompt: {
		source: CopySource,
		clipboard: ClipboardOutcome,
		/** The prompt and the migration its code belongs to; null when the API gave none. */
		started: Schema.NullOr(Schema.Struct({ prompt: Schema.String, migration: V2Migration })),
		failure: Schema.NullOr(LoadFailure),
	},
	WrotePrompt: { source: CopySource, isWritten: Schema.Boolean },
	ElapsedCopyStatus: {},
} as const

export const PromptMessage = UiSchema.TaggedEnum(PROMPT_MESSAGES)
export type PromptMessage = typeof PromptMessage.Type

export const MigrationMessage = UiSchema.TaggedEnum({
	...PROMPT_MESSAGES,
	ReadClock: { nowMs: Schema.Number },
	Ticked: { nowMs: Schema.Number },
	ClickedRetry: {},
	/** Opens a done step to see what happened in it; null goes back to what happens now. */
	PickedStep: { step: Schema.NullOr(TrailStep) },
	ClickedChange: { kind: ChangeKind, change: V2MigrationUpdateParams },
	SettledChange: {
		kind: ChangeKind,
		migration: Schema.NullOr(V2Migration),
		failure: Schema.NullOr(LoadFailure),
	},
	/** The alerts to turn on; none leaves all of them off. */
	ClickedTurnOnAlerts: { itemIds: Schema.Array(Schema.String) },
	/** Opens a tool's row, or closes it. */
	ToggledTool: { tool: Schema.String },
	PickedToolTab: { tab: Schema.String },
	/** All entries of the open tab, not only the first few. */
	ClickedShowAll: {},
	ClickedMoreToolItems: { cursor: Schema.String },
	/** Opens a row of what the check found, or closes it. */
	ToggledResult: { row: ResultRow },
	/** All entries of the open row, not only the first few. */
	ClickedAllResults: {},
	ClickedMoreResults: { cursor: Schema.String },
	/** Turns on the alerts of the open sheet although they fire differently. */
	ClickedTurnOnDiffering: {
		items: Schema.Array(Schema.Struct({ id: Schema.String, checked_at: Schema.String })),
	},
	OpenedDifference: { difference: Difference },
	/** The list of what has no equal in Maple. */
	OpenedCannotMove: {},
	ClickedMoreItems: { cursor: Schema.String },
	ClosedSheet: {},
	ClickedHelp: { href: Schema.String },
	/** Where to change how long Maple keeps data. */
	OpenedRetention: {},
	AskedConfirm: { confirm: MigrationConfirm },
	DismissedConfirm: {},
})
export type MigrationMessage = typeof MigrationMessage.Type

/** The page's clock; the poll reads it again. */
export const ReadMigrationClock = Command.make("migration/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => MigrationMessage.ReadClock({ nowMs })),
)

/** Sends `ElapsedCopyStatus` once a button has said "Copied" long enough. */
export const WaitCopyStatus = Command.make("migration/WaitCopyStatus", {}, () =>
	afterCopyStatusHold(PromptMessage.ElapsedCopyStatus()),
)

/** A way to reach us, from the page's menu: a menu item has no `<a>` of its own. */
export class OpenHelp extends Command.Service<OpenHelp>()("migration/OpenHelp", {
	args: { href: Schema.String },
}) {
	static readonly layer = this.toLayer(({ href }) =>
		Effect.sync(() => {
			window.open(href, "_blank", "noopener,noreferrer")
		}),
	)
}

/** Which migration a read is about: one by id, or the organization's current one. */
export const MigrationLookupId = Schema.NullOr(MigrationId)
