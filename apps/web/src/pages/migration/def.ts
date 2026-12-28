/** The migration page's props, Model, reads and the state its parts draw from. */
import type { V2Migration } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { MigrationNextStepCode } from "@maple/domain/migration/next-step"
import { Html } from "effect/ui/html"
import { Array as Arr, Schema } from "effect"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { nativePageProps } from "../../context"
import { GetMigration, ListMigrationDays, ListMigrationItemsPage } from "../../queries/migration"
import { latestValueOf } from "../../queries/result"
import { ReadSessionGrants } from "../../queries/session-grants"
import { MigrationSearch } from "../../route/search"
import { COPY_FIELDS, ENTRY_COPY } from "./copy-flow"
import { importedHistory, openStepOf, toolTabs } from "./derive"
import type { Clock } from "./format"
import { ChangeKind, Difference, MigrationConfirm, MigrationMessage, ResultRow, TrailStep } from "./messages"
import { hasResults, kindResult, resultKinds } from "./results"

export const MigrationProps = nativePageProps({ search: MigrationSearch })
export type MigrationProps = typeof MigrationProps.Type

export const MIGRATION_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [{ label: "Migration" }]

export const MigrationSheet = Schema.Union([
	/** The items with one difference, of the migration they were opened for. */
	Schema.TaggedStruct("Difference", { migrationId: Schema.String, difference: Difference }),
	/** What has no equal in Maple, with the later pages asked for by "Load more". */
	Schema.TaggedStruct("CannotMove", { migrationId: Schema.String, cursors: Schema.Array(Schema.String) }),
])
export type MigrationSheet = typeof MigrationSheet.Type

/** The tool whose row is open and what of it shows. */
export const OpenTool = Schema.Struct({
	tool: Schema.String,
	/** A tab's id; null for the first one. */
	tab: Schema.NullOr(Schema.String),
	isAll: Schema.Boolean,
	cursors: Schema.Array(Schema.String),
})
export type OpenTool = typeof OpenTool.Type

/** The open row of what the check found. */
export const OpenResult = Schema.Struct({
	row: ResultRow,
	isAll: Schema.Boolean,
	cursors: Schema.Array(Schema.String),
})
export type OpenResult = typeof OpenResult.Type

export const MigrationModel = Schema.Struct({
	/** The clock, read on entry and on each poll; 0 until then. */
	nowMs: Schema.Number,
	...COPY_FIELDS,
	/** The migration `prompt` was made for and what it waited for: past that, its code is used or expired. */
	promptFor: Schema.NullOr(Schema.Struct({ migrationId: Schema.String, code: MigrationNextStepCode })),
	pending: Schema.NullOr(ChangeKind),
	/** The difference the pending change decides: its sheet closes with it. */
	deciding: Schema.NullOr(Difference),
	/** The done step that is open in place of what happens now, of the migration it was opened for. */
	openStep: Schema.NullOr(Schema.Struct({ migrationId: Schema.String, step: TrailStep })),
	openTool: Schema.NullOr(OpenTool),
	openResult: Schema.NullOr(OpenResult),
	sheet: Schema.NullOr(MigrationSheet),
	/** The open question, about the migration it was asked for. */
	confirm: Schema.NullOr(Schema.Struct({ migrationId: Schema.String, question: MigrationConfirm })),
})
export type MigrationModel = typeof MigrationModel.Type

export const ENTRY_MODEL: MigrationModel = {
	nowMs: 0,
	...ENTRY_COPY,
	promptFor: null,
	pending: null,
	deciding: null,
	openStep: null,
	openTool: null,
	openResult: null,
	sheet: null,
	confirm: null,
}

/** The read the page shows: one migration by id, or the current one. */
export const lookupOf = (props: MigrationProps) => ({
	orgId: props.context.orgId,
	id: props.search.id ?? null,
})

const EVERY_ITEM = { tool: null, kind: null, kindName: null, state: null, checkState: null } as const

/** The first page, then each "Load more" cursor. */
const pagesOf = <Page>(page: Page, cursors: ReadonlyArray<string>) => [
	{ ...page, cursor: null },
	...Arr.map(cursors, (cursor) => ({ ...page, cursor })),
]

const cannotMovePages = (orgId: string, migration: V2Migration | null, sheet: MigrationSheet | null) =>
	sheet?._tag !== "CannotMove" || sheet.migrationId !== migration?.id
		? []
		: pagesOf({ orgId, id: migration.id, ...EVERY_ITEM, state: "cannot_move" as const }, sheet.cursors)

/** The entries of the open tool's tab, unless the migration itself has them. */
const toolPages = (orgId: string, migration: V2Migration | null, open: OpenTool | null) => {
	if (migration === null || open === null) return []
	const tabs = toolTabs(migration, open.tool)
	const tab = Arr.findFirst(tabs, ({ id }) => id === open.tab)
	const shown = tab._tag === "Some" ? tab.value : tabs[0]
	return shown?._tag !== "Items"
		? []
		: pagesOf(
				{
					orgId,
					id: migration.id,
					...EVERY_ITEM,
					tool: open.tool,
					kind: shown.kind,
					kindName: shown.kindName,
				},
				open.cursors,
			)
}

/** What the check found shows: during the check, and when its done step is opened again. */
const showsResults = (migration: V2Migration, model: Pick<MigrationModel, "openStep">): boolean => {
	const open = openStepOf(model, migration)
	return open === null ? hasResults(migration) : open === "check"
}

/** The compared items of each kind: the first hundred, and what "Load more" asked for in the open row. */
const comparedPages = (orgId: string, migration: V2Migration | null, model: MigrationModel) => {
	if (migration === null || !showsResults(migration, model)) return []
	const { openResult } = model
	const kinds = Arr.filter(resultKinds(migration), (kind) => kindResult(migration, kind).compared > 0)
	return Arr.flatMap(kinds, (kind) =>
		pagesOf(
			{ orgId, id: migration.id, ...EVERY_ITEM, kind, state: "created" as const },
			openResult?.row === kind ? openResult.cursors : [],
		),
	)
}

export const MigrationDef = Html.component({
	name: "MigrationPage",
	props: MigrationProps,
	model: MigrationModel,
	message: MigrationMessage,
	queries: {
		migration: { query: GetMigration, args: ({ props }) => lookupOf(props) },
		cannotMove: {
			queryMany: ListMigrationItemsPage,
			args: ({ props, model, queries }) =>
				cannotMovePages(props.context.orgId, latestValueOf(queries.migration), model.sheet),
		},
		toolItems: {
			queryMany: ListMigrationItemsPage,
			args: ({ props, model, queries }) =>
				toolPages(props.context.orgId, latestValueOf(queries.migration), model.openTool),
		},
		compared: {
			queryMany: ListMigrationItemsPage,
			args: ({ props, model, queries }) =>
				comparedPages(props.context.orgId, latestValueOf(queries.migration), model),
		},
		days: {
			query: ListMigrationDays,
			args: ({ props, model, queries }) => {
				const migration = latestValueOf(queries.migration)
				return migration === null || !showsResults(migration, model) || !importedHistory(migration)
					? undefined
					: { orgId: props.context.orgId, id: migration.id }
			},
		},
		/** What the check left. A hundred at a time: the next ones follow once these are decided. */
		differing: {
			query: ListMigrationItemsPage,
			args: ({ props, queries }) => {
				const migration = latestValueOf(queries.migration)
				return migration?.next_step.code !== "review_check"
					? undefined
					: {
							orgId: props.context.orgId,
							id: migration.id,
							...EVERY_ITEM,
							checkState: "differs" as const,
							cursor: null,
						}
			},
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type MigrationQueries = Parameters<Parameters<typeof MigrationDef.view>[0]>[0]["queries"]

/** What every part of the page draws from. */
export type PageState = Readonly<{
	model: MigrationModel
	/** The API decides while the session's grants are unread: only a known denial locks a control. */
	grants: ReadonlyArray<Policy.Permission>
	clock: Clock
	/** Retention is a setting of the hosted product. */
	hasRetention: boolean
}>

export const pageStateOf = (
	props: MigrationProps,
	model: MigrationModel,
	queries: Pick<MigrationQueries, "grants">,
): PageState => ({
	model,
	grants: latestValueOf(queries.grants) ?? Policy.allPermissions,
	clock: { nowMs: model.nowMs, timeZone: props.context.timeZone },
	hasRetention: props.context.requiresSession,
})
