/** What each message does to the migration page. */
import { Navigate, toast } from "../../app-requests"
import {
	ChangeMigration,
	CopyMigrationPrompt,
	PollMigration,
	RefreshMigration,
	TurnOnDifferingAlerts,
	TurnOnMigrationAlerts,
} from "../../queries/migration"
import { failureOf, latestValueOf } from "../../queries/result"
import { AppRoute, hrefOf } from "../../route"
import { isSameDifference, openPrompt } from "./derive"
import { lookupOf, type MigrationDef, type MigrationModel } from "./def"
import { afterCopy, afterPrompt } from "./copy-flow"
import { type ChangeKind, type CopySource, type MigrationConfirm, OpenHelp } from "./messages"
import { isStillCounted } from "./results"

type Impl = Parameters<typeof MigrationDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedCopy: unknown }>
type Step = Parameters<Update["ClickedCopy"]>[0]

const MIGRATION_URL = hrefOf(AppRoute.Migration({ search: {} }))

const FAILED_CHANGE = {
	history: "Couldn't change the history",
	continue: "Couldn't go on to the history",
	start: "Couldn't start the import",
	resume: "Couldn't continue the import",
	merged: "Couldn't mark the pull request as merged",
	skip_tool: "Couldn't leave the tool out",
	skip_service: "Couldn't leave the service out",
	accept: "Couldn't save your decision",
	review: "Couldn't finish the check",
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

/** The difference whose sheet is open, which is what a click there decides. */
const openDifference = ({ sheet }: MigrationModel) => (sheet?._tag === "Difference" ? sheet.difference : null)

const withSheet = ($: Step, sheet: MigrationModel["sheet"]) => $.evolve({ sheet })

export const migrationUpdate: Update = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	Ticked: ($, { nowMs }) => {
		const migration = latestValueOf($.queries.migration)
		const { sheet, openTool, openResult } = $.model
		// "Load more" adds a read per page, and those are not all repeated every few seconds.
		const hasMore =
			(sheet?._tag === "CannotMove" && sheet.cursors.length > 0) ||
			(openTool?.cursors.length ?? 0) > 0 ||
			(openResult?.cursors.length ?? 0) > 0
		const days = latestValueOf($.queries.days)
		const next = $.evolve({ nowMs, prompt: openPrompt($.model, migration) }).run(
			PollMigration.make({
				readsItems: !hasMore,
				readsDays: failureOf($.queries.days) !== null || (days !== null && isStillCounted(days)),
			}),
		)
		// Else the page would go back to the start once this migration is over.
		return $.props.search.view === "start" && migration !== null && migration.next_step.turn !== "done"
			? next.run(Navigate.make({ url: MIGRATION_URL, isReplace: true }))
			: next
	},
	ClickedRetry: ($) => $.run(RefreshMigration.make({})),
	PickedStep: ($, { step }) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null
			? $.model
			: $.evolve({
					openStep: step === null ? null : { migrationId: migration.id, step },
					openTool: null,
					openResult: null,
				})
	},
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
			: $.evolve({ pending: kind, deciding: openDifference($.model) }).run(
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
			return $.evolve({ pending: null, deciding: null }).run(
				toast("error", FAILED_CHANGE[kind], failure.message),
			)
		}
		// Some rules failed, so the page asks about those again. Their differences are accepted by then,
		// so a sheet about them has nothing left to show and closes too.
		const isPartial = kind === "enable_alerts" && migration?.next_step.code === "turn_on_alerts"
		// Only what asked for this change closes: another sheet or question may be open by now.
		const { deciding } = $.model
		const shown = openDifference($.model)
		const next = $.evolve({
			pending: null,
			deciding: null,
			confirm:
				$.model.confirm !== null && CONFIRMED_KIND[$.model.confirm.question._tag] === kind
					? null
					: $.model.confirm,
			sheet:
				deciding !== null && shown !== null && isSameDifference(deciding, shown)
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
	ClickedTurnOnDiffering: ($, { items }) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null || $.model.pending !== null
			? $.model
			: $.evolve({ pending: "enable_alerts", deciding: openDifference($.model) }).run(
					TurnOnDifferingAlerts.make({
						orgId: $.props.context.orgId,
						id: migration.id,
						lookupId: lookupOf($.props).id,
						items,
					}),
				)
	},
	ToggledTool: ($, { tool }) =>
		$.evolve({
			openTool: $.model.openTool?.tool === tool ? null : { tool, tab: null, isAll: false, cursors: [] },
		}),
	PickedToolTab: ($, { tab }) =>
		$.model.openTool === null
			? $.model
			: $.evolve({ openTool: { tool: $.model.openTool.tool, tab, isAll: false, cursors: [] } }),
	ClickedShowAll: ($) =>
		$.model.openTool === null ? $.model : $.evolve({ openTool: { ...$.model.openTool, isAll: true } }),
	ClickedMoreToolItems: ($, { cursor }) => {
		const { openTool } = $.model
		return openTool === null || openTool.cursors.includes(cursor)
			? $.model
			: $.evolve({ openTool: { ...openTool, cursors: [...openTool.cursors, cursor] } })
	},
	ToggledResult: ($, { row }) =>
		$.evolve({
			openResult: $.model.openResult?.row === row ? null : { row, isAll: false, cursors: [] },
		}),
	ClickedAllResults: ($) =>
		$.model.openResult === null
			? $.model
			: $.evolve({ openResult: { ...$.model.openResult, isAll: true } }),
	ClickedMoreResults: ($, { cursor }) => {
		const { openResult } = $.model
		return openResult === null || openResult.cursors.includes(cursor)
			? $.model
			: $.evolve({
					openResult: { ...openResult, isAll: true, cursors: [...openResult.cursors, cursor] },
				})
	},
	OpenedDifference: ($, { difference }) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null
			? $.model
			: withSheet($, { _tag: "Difference", migrationId: migration.id, difference })
	},
	OpenedCannotMove: ($) => {
		const migration = latestValueOf($.queries.migration)
		return migration === null
			? $.model
			: withSheet($, { _tag: "CannotMove", migrationId: migration.id, cursors: [] })
	},
	ClickedMoreItems: ($, { cursor }) => {
		const { sheet } = $.model
		return sheet?._tag !== "CannotMove" || sheet.cursors.includes(cursor)
			? $.model
			: withSheet($, { ...sheet, cursors: [...sheet.cursors, cursor] })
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
