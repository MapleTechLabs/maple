import * as AWS from "@alchemy.run/aws"
import type * as Output from "alchemy/Output"
import { renamedFrom } from "alchemy/Rename"
import * as Redacted from "effect/Redacted"

/**
 * Secrets Manager entries under `<prefix>/<id>`, for an ECS service's `secrets`. Credentials go
 * here, not in `env`: task-definition env is readable by anyone with `ecs:DescribeTaskDefinition`.
 * Alchemy grants the execution role exactly these ARNs.
 *
 * Logical IDs are scoped as `<namespace>/<id>` so two ECS services never collide in stack state
 * (alchemy keys state globally by logical ID across resource types). `renamedFrom(id)` migrates
 * pre-scoping state rows in place with zero physical churn.
 *
 * Until that rename is removed, an id must be unique across services too: two resources with the
 * same former name make the whole deploy fail at plan time.
 */
export const ecsSecrets =
	(namespace: string, prefix: string, tags: Record<string, string>) =>
	(id: string, value: string | Redacted.Redacted | Output.Output<Redacted.Redacted>) =>
		AWS.SecretsManager.Secret(`${namespace}/${id}`, {
			name: `${prefix}/${id}`,
			secretString: typeof value === "string" ? Redacted.make(value) : value,
			tags,
		}).pipe(renamedFrom(id))
