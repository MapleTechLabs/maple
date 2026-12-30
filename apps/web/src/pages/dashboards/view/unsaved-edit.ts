/** Edits whose dialog closes on Save, each held until its write lands so Try again can send it again. */
import { DashboardVariableSchema } from "@maple/domain/http"
import { Schema } from "effect"
import { RenameBoard, SaveBoardTags, SaveBoardVariables } from "./writes"

export const UnsavedEdit = Schema.TaggedUnion({
	Name: { name: Schema.String },
	Tags: { tags: Schema.Array(Schema.String) },
	Variables: { variables: Schema.Array(DashboardVariableSchema) },
})
export type UnsavedEdit = typeof UnsavedEdit.Type

/** `generation` says which write lands, so an earlier one never drops a newer edit. */
export const HeldEdit = Schema.Struct({
	generation: Schema.Number,
	edit: UnsavedEdit,
	/** Its write failed: Try again sends only these, never one still being saved. */
	isFailed: Schema.Boolean,
})
export type HeldEdit = typeof HeldEdit.Type

export const writeOfEdit = (
	{ orgId, dashboardId }: { readonly orgId: string; readonly dashboardId: string },
	{ generation: editGeneration, edit }: HeldEdit,
) => {
	const target = { orgId, dashboardId, editGeneration }
	return UnsavedEdit.match(edit, {
		Name: ({ name }) => RenameBoard.make({ ...target, name }),
		Tags: ({ tags }) => SaveBoardTags.make({ ...target, tags }),
		Variables: ({ variables }) => SaveBoardVariables.make({ ...target, variables }),
	})
}
