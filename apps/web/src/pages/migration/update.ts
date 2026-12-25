/** What each message does to the migration page. */
import { Array as Arr } from "effect"
import { Navigate, toast } from "../../app-requests"
import {
	ChangeMigration,
	CopyMigrationPrompt,
	PollMigration,
	RefreshMigration,
	TurnOnMigrationAlerts,
} from "../../queries/migration"
import { latestValueOf } from "../../queries/result"
import { AppRoute, hrefOf } from "../../route"
import { openPrompt } from "./derive"
import { lookupOf, type MigrationDef, type MigrationModel } from "./def"
import { afterCopy, afterPrompt } from "./copy-flow"
import {
	type ChangeKind,
	type CopySource,
	FocusMigrationElement,
	type ItemFilter,
	type MigrationConfirm,
	OpenHelp,
} from "./messages"
import { BACK_TO_LIST_ID, itemRowId } from "./name-cell"

type Impl = Parameters<typeof MigrationDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedCopy: unknown }>
type Step = Parameters<Update["ClickedCopy"]>[0]

const MIGRATION_URL = hrefOf(AppRoute.Migration({ search: {} }))

const FAILED_CHANGE = {
	history: "Couldn't change the history",
	pause: "Couldn't pause the import",
	resume: "Couldn't continue the import",
	merged: "Couldn't mark the pull request as merged",
	skip_tool: "Couldn't leave the tool out",
	skip_service: "Couldn't leave the service out",
	accept: "Couldn't accept the difference",
	enable_alerts: "Couldn't change the alerts",
	finish: "Couldn't finish the migration",
	stop: "Couldn't stop the migration",
} as const satisfies { readonly [Kind in ChangeKind]: string }

const CONFIRMED_KIND = {
	Stop: "stop",
	SkipTool: "skip_tool",
	SkipService: "skip_service",
} as const satisfies { readonly [Tag in MigrationConfirm["_tag"]]: ChangeKind }

/** A prompt was made: the page goes to the migration it belongs to. */
const withPrompt = (
	$: Step,
	source: CopySource,
	prompt: string | null,
	isWritten: boolean,
	promptFor: MigrationModel["promptFor"],
) => {
	const { state, request } = afterCopy(source, prompt, isWritten)
	const next = $.evolve({ ...state, promptFor }).run(request)
	// The menu's copy has no button left that could say so.
	const shown =
		source === "menu" && isWritten
			? next.run(toast("success", "Prompt copied", "Paste it into your coding agent."))
			: next
	// An older report, or the page to start from, makes way for the migration the code belongs to.
	return $.props.search.id === undefined && $.props.search.view === undefined
		? shown
		: shown.run(Navigate.make({ url: MIGRATION_URL, isReplace: false }))
}

const withSheet = ($: Step, sheet: MigrationModel["sheet"]) => $.evolve({ sheet })

const withItems = ($: Step, filter: ItemFilter) => {
	const migration = latestValueOf($.queries.migration)
	return migration === null
		? $.model
		: withSheet($, { _tag: "Items", migrationId: migration.id, filter, cursors: [], openItem: null })
}

export const migrationUpdate: Update = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	Ticked: ($, { nowMs }) => {
		const migration = latestValueOf($.queries.migration)
		const { sheet } = $.model
		// "Load more" adds a read per page, and those are not all repeated every few seconds.
		const readsSheet = sheet?._tag === "Days" || (sheet?._tag === "Items" && sheet.cursors.length === 0)
		const next = $.evolve({ nowMs, prompt: openPrompt($.model, migration) }).run(
			PollMigration.make({ readsSheet }),
		)
		// Else the page would go back to the start once this migration is over.
		return $.props.search.view === "start" && migration !== null && migration.next_step.turn !== "done"
			? next.run(Navigate.make({ url: MIGRATION_URL, isReplace: true }))
			: next
	},
	ClickedRetry: ($) => $.run(RefreshMigration.make({})),
	ClickedCopy: ($, { source, sentence }) =>
		$.model.minting !== null
			? $.model
			: $.evolve({ minting: source }).run(
					CopyMigrationPrompt.make({ orgId: $.props.context.orgId, source, sentence }),
				),
	SettledPrompt: ($, message) => {
		const { source, clipboard, started } = message
		// Without a new prompt, one that was refused by the clipboard before stays to be copied by hand.
		const promptFor =
			started === null
				? $.model.promptFor
				: { migrationId: started.migration.id, code: started.migration.next_step.code }
		if (started === null || clipboard === "not_attempted") {
			const { state, request } = afterPrompt(message)
			return $.evolve({ ...state, promptFor }).run(request)
		}
		return withPrompt($, source, started.prompt, clipboard === "written", promptFor)
	},
	WrotePrompt: ($, { source, isWritten }) =>
		withPrompt($, source, $.model.prompt, isWritten, $.model.promptFor),
	ElapsedCopyStatus: ($) => $.evolve({ copied: { ...$.model.copied, status: "idle" } }),
	ClickedChange: ($, { kind, change }) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null || $.model.pending !== null
			? $.model
			: $.evolve({ pending: kind }).run(
					ChangeMigration.make({
						orgId: $.props.context.orgId,
						id: migration.id,
						lookupId: lookupOf($.props).id,
						kind,
						change,
					}),
				)
	},
	SettledChange: ($, { kind, migration, failure }) => {
		if (failure !== null) {
			return $.evolve({ pending: null }).run(toast("error", FAILED_CHANGE[kind], failure.message))
		}
		// Some rules failed, so Maple still asks: the sheet stays, with the alerts that were left out.
		const isPartial = kind === "enable_alerts" && migration?.next_step.code === "turn_on_alerts"
		// Only what asked for this change closes: another sheet or question may be open by now.
		const next = $.evolve({
			pending: null,
			confirm:
				$.model.confirm !== null && CONFIRMED_KIND[$.model.confirm.question._tag] === kind
					? null
					: $.model.confirm,
			sheet:
				kind === "enable_alerts" && !isPartial && $.model.sheet?._tag === "Alerts"
					? null
					: $.model.sheet,
		})
		return isPartial
			? next.run(toast("error", "Some alerts are still off", "Try again, or leave them off."))
			: next
	},
	ClickedTurnOnAlerts: ($, { itemIds }) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null || $.model.pending !== null
			? $.model
			: $.evolve({ pending: "enable_alerts" }).run(
					TurnOnMigrationAlerts.make({
						orgId: $.props.context.orgId,
						id: migration.id,
						lookupId: lookupOf($.props).id,
						itemIds,
					}),
				)
	},
	ToggledServices: ($) => $.evolve({ areServicesOpen: !$.model.areServicesOpen }),
	OpenedItems: ($, { filter }) => withItems($, filter),
	PickedItemFilter: ($, { filter }) => withItems($, filter),
	ClickedMoreItems: ($, { cursor }) => {
		const { sheet } = $.model
		return sheet?._tag !== "Items" || sheet.cursors.includes(cursor)
			? $.model
			: withSheet($, { ...sheet, cursors: [...sheet.cursors, cursor] })
	},
	OpenedItem: ($, { itemId }) => {
		const { sheet } = $.model
		return sheet?._tag === "Items"
			? withSheet($, { ...sheet, openItem: itemId }).run(
					FocusMigrationElement.make({ id: BACK_TO_LIST_ID }),
				)
			: $.model
	},
	ClosedItem: ($) => {
		const { sheet } = $.model
		return sheet?._tag === "Items" && sheet.openItem !== null
			? withSheet($, { ...sheet, openItem: null }).run(
					FocusMigrationElement.make({ id: itemRowId(sheet.openItem) }),
				)
			: $.model
	},
	OpenedDays: ($, { tool, signal }) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null
			? $.model
			: withSheet($, { _tag: "Days", migrationId: migration.id, tool, signal })
	},
	OpenedAlerts: ($) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null
			? $.model
			: withSheet($, { _tag: "Alerts", migrationId: migration.id, off: [] })
	},
	ToggledAlert: ($, { itemId }) => {
		const { sheet } = $.model
		if (sheet?._tag !== "Alerts") return $.model
		const isOff = Arr.contains(sheet.off, itemId)
		return withSheet($, {
			...sheet,
			off: isOff ? Arr.filter(sheet.off, (id) => id !== itemId) : [...sheet.off, itemId],
		})
	},
	ClosedSheet: ($) => withSheet($, null),
	ClickedHelp: ($, { href }) => $.run(OpenHelp.make({ href })),
	OpenedRetention: ($) =>
		$.run(
			Navigate.make({
				url: hrefOf(AppRoute.Settings({ search: { tab: "retention" } })),
				isReplace: false,
			}),
		),
	AskedConfirm: ($, { confirm }) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null
			? $.model
			: $.evolve({ confirm: { migrationId: migration.id, question: confirm } })
	},
	DismissedConfirm: ($) => $.evolve({ confirm: null }),
}
