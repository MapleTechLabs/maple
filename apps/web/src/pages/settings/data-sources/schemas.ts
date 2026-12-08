/** The Data sources tab's screens and drafts: which view shows, and the connect and curation forms as typed. */
import { DataSourceEnvironment, DataSourceKind } from "@maple/domain/data-sources"
import { V2DataSourceTestResult } from "@maple/domain/http/v2"
import { Schema } from "effect"

/** Which view the tab shows: the list, the kind picker, the connect or edit form, or one source. */
export const Screen = Schema.Union([
	Schema.TaggedStruct("List", {}),
	Schema.TaggedStruct("PickKind", {}),
	/** `editing` is the source's public id; `null` connects a new one. */
	Schema.TaggedStruct("Form", { kind: DataSourceKind, editing: Schema.NullOr(Schema.String) }),
	Schema.TaggedStruct("Detail", { id: Schema.String }),
])
export type Screen = typeof Screen.Type

/** The connect form as typed; tags stay one comma-separated string until submit. */
export const Draft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	environment: DataSourceEnvironment,
	tags: Schema.String,
	agentAccess: Schema.Boolean,
	agentPii: Schema.Boolean,
	url: Schema.String,
	user: Schema.String,
	database: Schema.String,
	/** Blank on edit keeps the stored password. */
	password: Schema.String,
	/** Blank on edit keeps the stored key. */
	secretKey: Schema.String,
})
export type Draft = typeof Draft.Type

export const DraftField = Schema.Literals([
	"name",
	"description",
	"tags",
	"url",
	"user",
	"database",
	"password",
	"secretKey",
])
export type DraftField = typeof DraftField.Type

/** A catalog entry's curation while it is edited. */
export const EntryDraft = Schema.Struct({
	name: Schema.String,
	note: Schema.String,
	/** `null` uses the field the source reported, `""` none at all, else the chosen field. */
	timeField: Schema.NullOr(Schema.String),
	fieldNotes: Schema.Record(Schema.String, Schema.String),
})
export type EntryDraft = typeof EntryDraft.Type

export const TestOutcome = Schema.Struct({ id: Schema.String, result: V2DataSourceTestResult })
export type TestOutcome = typeof TestOutcome.Type

/** Each environment as the tab names it. */
export const ENVIRONMENT_LABEL = {
	production: "Production",
	staging: "Staging",
	development: "Development",
	other: "Other",
} as const satisfies Record<DataSourceEnvironment, string>
