import { Schema } from "effect"
import {
	MigrationCheckPart,
	MigrationCheckState,
	MigrationFileSignal,
	MigrationItemKind,
	MigrationStep,
} from "@maple/domain/migration/model"
import { MigrationNextStepCode, MigrationTurn } from "@maple/domain/migration/next-step"

/** Where a migration stands, in words the coding agent acts on. */
const position = {
	/** Null when the organization never had a migration. */
	nextStep: Schema.NullOr(
		Schema.Struct({
			step: MigrationStep,
			turn: MigrationTurn,
			code: MigrationNextStepCode,
			subject: Schema.NullOr(Schema.String),
			until: Schema.NullOr(Schema.String),
		}),
	),
	pageUrl: Schema.String,
	stands: Schema.String,
	/** In this order. */
	doNow: Schema.Array(Schema.String),
	waitingFor: Schema.Array(Schema.String),
}

export const MigrationReportOutput = Schema.Struct({ message: Schema.String, ...position })

const checkedItem = {
	tool: Schema.String,
	kind: MigrationItemKind,
	sourceId: Schema.String,
	name: Schema.String,
	/** `unchecked`: never compared. `differs`: Maple shows other numbers. */
	state: MigrationCheckState,
	summary: Schema.NullOr(Schema.String),
}

export const CompareMigrationItemOutput = Schema.Struct({
	message: Schema.String,
	item: Schema.Struct({ ...checkedItem, mapleUrl: Schema.NullOr(Schema.String) }),
	from: Schema.String,
	to: Schema.String,
	parts: Schema.Array(MigrationCheckPart),
	/** What usually makes numbers differ, the most likely first. Empty when they match. */
	likelyCauses: Schema.Array(Schema.String),
	...position,
})

export const FinishMigrationCheckOutput = Schema.Struct({
	message: Schema.String,
	items: Schema.Struct({ matches: Schema.Number, differs: Schema.Number, accepted: Schema.Number }),
	/** The imported history, day by day. */
	days: Schema.Struct({
		matching: Schema.Number,
		differing: Schema.Number,
		notCounted: Schema.Number,
		/** Some of the days that differ. */
		examples: Schema.Array(
			Schema.Struct({
				tool: Schema.String,
				signal: MigrationFileSignal,
				day: Schema.String,
				sourceRecords: Schema.NullOr(Schema.Number),
				uploadedRecords: Schema.Number,
				importedRecords: Schema.Number,
				mapleRecords: Schema.NullOr(Schema.Number),
			}),
		),
	}),
	...position,
})

export const GetMigrationOutput = Schema.Struct({
	...position,
	counts: Schema.Array(Schema.String),
	/** Some of the items the old tools hold that nobody decided about yet. */
	undecidedItems: Schema.Array(
		Schema.Struct({
			tool: Schema.String,
			kind: MigrationItemKind,
			sourceId: Schema.String,
			name: Schema.String,
		}),
	),
	/** During the check: some of the items not compared yet, then some that differ. */
	itemsToCheck: Schema.Array(Schema.Struct(checkedItem)),
})
