import * as AWS from "@alchemy.run/aws"
import type * as Output from "alchemy/Output"
import { renamedFrom } from "alchemy/Rename"
import * as Redacted from "effect/Redacted"

/**
 * The namespace that owned each logical ID before IDs were scoped. Closed: a secret added since
 * has no former row, and two secrets claiming one former ID fail the whole deploy.
 */
const UNSCOPED_ID_OWNER = new Map([
	["database-url", "electric"],
	["api-secret", "electric"],
	["tinybird-ingest-append-token", "ingest"],
	["maple-pg-url", "ingest"],
	["ingest-ch-password-slot-keys", "ingest"],
	["ingest-key-lookup-hmac-key", "ingest"],
	["autumn-secret-key", "ingest"],
	["replay-r2-secret-access-key", "ingest"],
	["internal-token", "scraper"],
	["otel-ingest-key", "scraper"],
	["shadow-internal-token", "shadow"],
])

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
	(id: string, value: string | Redacted.Redacted | Output.Output<Redacted.Redacted>) => {
		const secret = AWS.SecretsManager.Secret(`${namespace}/${id}`, {
			name: `${prefix}/${id}`,
			secretString: typeof value === "string" ? Redacted.make(value) : value,
			tags,
		})
		return UNSCOPED_ID_OWNER.get(id) === namespace ? secret.pipe(renamedFrom(id)) : secret
	}
