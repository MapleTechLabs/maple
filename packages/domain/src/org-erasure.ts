import { Schema } from "effect"

/**
 * What a deleted organization left outside Postgres, one kind per store: a `chat_session` is one
 * agent conversation's Durable Object, `replay_blobs` the org's session-replay objects,
 * `source_maps` its uploaded source map objects, `migration_uploads` the files of a migration that
 * are not imported yet, and `warehouse` its rows in one warehouse datasource.
 */
export const OrgErasureKind = Schema.Literals([
	"chat_session",
	"replay_blobs",
	"source_maps",
	"migration_uploads",
	"warehouse",
])
export type OrgErasureKind = typeof OrgErasureKind.Type
