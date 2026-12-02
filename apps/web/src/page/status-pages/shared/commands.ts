import { Effect, Schema } from "effect"
import { Command } from "foldkit"
import type { CallableTaggedStruct } from "foldkit/schema"
import { statusPageOrgKey } from "@maple/domain/status-page"

export * from "../../../native/pages/status-pages/api"

/** Derives the org's address key (`statusPageOrgKey`, a SHA-256 digest) as a Command, off the update path. */
export const computeOrgKey = <const Name extends string, const Tag extends string>(
	name: Name,
	completed: CallableTaggedStruct<Tag, { readonly orgKey: Schema.String }>,
) =>
	Command.define(name, {
		args: { orgId: Schema.String },
		messages: [completed],
		execute: ({ orgId }) => Effect.map(statusPageOrgKey(orgId), (orgKey) => completed({ orgKey })),
	})
