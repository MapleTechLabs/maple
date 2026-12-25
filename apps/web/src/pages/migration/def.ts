/** The migration page's props, Model, reads and the state its parts draw from. */
import type { V2Migration } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { MigrationFileSignal } from "@maple/domain/migration/model"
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
import type { Clock } from "./format"
import { ChangeKind, ItemFilter, MigrationConfirm, MigrationMessage } from "./messages"

export const MigrationProps = nativePageProps({ search: MigrationSearch })
export type MigrationProps = typeof MigrationProps.Type

export const MIGRATION_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [{ label: "Migration" }]

export const MigrationSheet = Schema.Union([
	/** Items of the migration the list was opened for. */
	Schema.TaggedStruct("Items", {
		migrationId: Schema.String,
		filter: ItemFilter,
		/** Later pages asked for by "Load more". */
		cursors: Schema.Array(Schema.String),
		/** The item whose comparison shows in place of the list. */
		openItem: Schema.NullOr(Schema.String),
	}),
	/** One signal's days, of the migration they were opened for. */
	Schema.TaggedStruct("Days", {
		migrationId: Schema.String,
		tool: Schema.String,
		signal: MigrationFileSignal,
	}),
	/** The alerts of one migration to turn on; `off` are the ones that were unchecked. */
	Schema.TaggedStruct("Alerts", { migrationId: Schema.String, off: Schema.Array(Schema.String) }),
])
export type MigrationSheet = typeof MigrationSheet.Type

export const MigrationModel = Schema.Struct({
	/** The clock, read on entry and on each poll; 0 until then. */
	nowMs: Schema.Number,
	...COPY_FIELDS,
	/** The migration `prompt` was made for and what it waited for: past that, its code is used or expired. */
	promptFor: Schema.NullOr(Schema.Struct({ migrationId: Schema.String, code: MigrationNextStepCode })),
	pending: Schema.NullOr(ChangeKind),
	areServicesOpen: Schema.Boolean,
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
	areServicesOpen: false,
	sheet: null,
	confirm: null,
}

/** The read the page shows: one migration by id, or the current one. */
export const lookupOf = (props: MigrationProps) => ({
	orgId: props.context.orgId,
	id: props.search.id ?? null,
})

/** The first page of the sheet's list, then each "Load more" cursor. */
const itemPages = (orgId: string, migration: V2Migration | null, sheet: MigrationSheet | null) => {
	if (sheet?._tag !== "Items" || sheet.migrationId !== migration?.id) return []
	const page = { orgId, id: migration.id, ...sheet.filter }
	return [{ ...page, cursor: null }, ...Arr.map(sheet.cursors, (cursor) => ({ ...page, cursor }))]
}

export const MigrationDef = Html.component({
	name: "MigrationPage",
	props: MigrationProps,
	model: MigrationModel,
	message: MigrationMessage,
	queries: {
		migration: { query: GetMigration, args: ({ props }) => lookupOf(props) },
		items: {
			queryMany: ListMigrationItemsPage,
			args: ({ props, model, queries }) =>
				itemPages(props.context.orgId, latestValueOf(queries.migration), model.sheet),
		},
		days: {
			query: ListMigrationDays,
			args: ({ props, model, queries }) => {
				const migration = latestValueOf(queries.migration)
				return model.sheet?._tag !== "Days" || model.sheet.migrationId !== migration?.id
					? undefined
					: {
							orgId: props.context.orgId,
							id: migration.id,
							tool: model.sheet.tool,
							signal: model.sheet.signal,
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
