/** `/migrate/spec.json`: the migration records as JSON Schema, from the schemas the import decodes with. */
import { migrationSpecDocument } from "@maple/domain/migration/spec"
import type { APIRoute } from "astro"
import { Schema } from "effect"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

export const GET: APIRoute = () =>
	new Response(`${encodeJson(migrationSpecDocument())}\n`, {
		headers: { "Content-Type": "application/json; charset=utf-8" },
	})
