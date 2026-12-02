// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { DataSourceKind } from "@maple/domain/data-sources"
import { clerkInstanceOf } from "../../../../page/settings/data-sources/draft"
import type { DraftField, DsCtx, DataSourcesTabMessage as Msg } from "./model"
import { textField } from "./view-field"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { SectionHeading } from "../../../kit/SectionHeading"
import { Separator } from "@maple/views/kit/Display"
import { Grid } from "@maple/views/kit/Grid"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// The connection half of the form: what each kind needs to reach the source.

type H = Html.H<Msg>
type Errors = Partial<Record<DraftField, string>>

const note = (h: H, text: string) =>
	Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(text)

const clickHouseFields = (
	h: H,
	ctx: DsCtx,
	isEditing: boolean,
	errors: Errors,
): ReadonlyArray<View.Content<Msg>> => [
	textField(h, {
		name: "url",
		label: "URL",
		value: ctx.model.draft.url,
		error: errors.url,
		placeholder: "https://your-clickhouse.example.com:8443",
		description:
			"The HTTP interface, usually https:// on port 8443. Plain http:// works but sends the password unencrypted.",
		isDisabled: ctx.model.isSaving,
	}),
	Grid(h, { sm: 2, gap: "3" }).children(
		textField(h, {
			name: "user",
			label: "User",
			value: ctx.model.draft.user,
			error: errors.user,
			isDisabled: ctx.model.isSaving,
		}),
		textField(h, {
			name: "database",
			label: "Database",
			value: ctx.model.draft.database,
			error: errors.database,
			isDisabled: ctx.model.isSaving,
		}),
	),
	textField(h, {
		name: "password",
		label: "Password",
		type: "password",
		value: ctx.model.draft.password,
		error: errors.password,
		placeholder: isEditing ? "Leave blank to keep the current password" : "Optional",
		isDisabled: ctx.model.isSaving,
	}),
	note(
		h,
		"Use a read-only user. Maple only runs SELECT queries, and the test warns when the user can write.",
	),
]

const INSTANCE_NOTE = {
	production: "Production instance (sk_live_ key).",
	development: "Development instance (sk_test_ key).",
} as const

const clerkFields = (
	h: H,
	ctx: DsCtx,
	isEditing: boolean,
	errors: Errors,
): ReadonlyArray<View.Content<Msg>> => {
	const instance = clerkInstanceOf(ctx.model.draft.secretKey)
	return [
		textField(h, {
			name: "secretKey",
			label: "Secret key",
			type: "password",
			value: ctx.model.draft.secretKey,
			error: errors.secretKey,
			placeholder: isEditing ? "Leave blank to keep the current key" : "sk_live_...",
			description:
				instance === null
					? "From the API keys page of your Clerk dashboard."
					: INSTANCE_NOTE[instance],
			isDisabled: ctx.model.isSaving,
		}),
		note(
			h,
			"Clerk secret keys can also write to your instance. Maple only calls Clerk's read endpoints with it, and stores it encrypted.",
		),
	]
}

export const connectionFields = (
	h: H,
	ctx: DsCtx,
	kind: DataSourceKind,
	isEditing: boolean,
	errors: Errors,
): ReadonlyArray<View.Content<Msg>> => [
	Separator(h, "horizontal", undefined),
	VStack(h, { gap: "4" }).children(
		SectionHeading(h, { title: "Connection", as: "h3" }),
		kind === "clickhouse"
			? clickHouseFields(h, ctx, isEditing, errors)
			: clerkFields(h, ctx, isEditing, errors),
	),
]
