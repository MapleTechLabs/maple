/** What happens on the migration page. */
import { MigrationId } from "@maple/primitives"
import { V2Migration, V2MigrationUpdateParams } from "@maple/domain/http/v2"
import {
	MigrationCheckState,
	MigrationFileSignal,
	MigrationItemKind,
	MigrationItemState,
} from "@maple/domain/migration/model"
import { LoadFailure } from "@maple/views/data/load-failure"
import { afterCopyStatusHold } from "@maple/views/kit/copy-button.helpers"
import { Command, Component, UiSchema } from "effect/ui"
import { Clock, Effect, Schema } from "effect"
import { ClipboardOutcome } from "../../kit/agent-handoff"

/** The button that asked for a prompt, so its own label says how the copy went. */
export const CopySource = Schema.Literals(["now", "menu", "repository"])
export type CopySource = typeof CopySource.Type

export const ChangeKind = Schema.Literals([
	"history",
	"pause",
	"resume",
	"merged",
	"skip_tool",
	"skip_service",
	"accept",
	"enable_alerts",
	"finish",
	"stop",
])
export type ChangeKind = typeof ChangeKind.Type

/** What the items sheet lists. */
export const ItemFilter = Schema.Struct({
	kind: Schema.NullOr(MigrationItemKind),
	state: Schema.NullOr(MigrationItemState),
	checkState: Schema.NullOr(MigrationCheckState),
})
export type ItemFilter = typeof ItemFilter.Type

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
	ClickedChange: { kind: ChangeKind, change: V2MigrationUpdateParams },
	SettledChange: {
		kind: ChangeKind,
		migration: Schema.NullOr(V2Migration),
		failure: Schema.NullOr(LoadFailure),
	},
	/** The alerts to turn on; none leaves all of them off. */
	ClickedTurnOnAlerts: { itemIds: Schema.Array(Schema.String) },
	ToggledServices: {},
	OpenedItems: { filter: ItemFilter },
	PickedItemFilter: { filter: ItemFilter },
	ClickedMoreItems: { cursor: Schema.String },
	OpenedItem: { itemId: Schema.String },
	ClosedItem: {},
	OpenedDays: { tool: Schema.String, signal: MigrationFileSignal },
	/** The list of alerts "Turn on" turns on. */
	OpenedAlerts: {},
	ToggledAlert: { itemId: Schema.String },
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

/** Moves focus to an element the update is about to draw. */
export const FocusMigrationElement = Command.make(
	"migration/Focus",
	{ args: { id: Schema.String } },
	({ id }) =>
		Effect.callback<typeof Component.noop>((resume) => {
			const handle = requestAnimationFrame(() => {
				document.getElementById(id)?.focus()
				resume(Effect.succeed(Component.noop))
			})
			return Effect.sync(() => cancelAnimationFrame(handle))
		}),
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
