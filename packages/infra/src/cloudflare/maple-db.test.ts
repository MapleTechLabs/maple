import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Output from "alchemy/Output"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { mapleDbEnv } from "./maple-db.ts"
import type { MapleDbResources } from "./stack.ts"
import type { MapleDbConsumer } from "./stage.ts"
import { MAPLE_DB_BINDING } from "./worker-runtime.ts"

const CONSUMERS: ReadonlyArray<MapleDbConsumer> = [
	"api",
	"ai",
	"alerting",
	"pollers",
	"security-audit",
	"chat-bot",
]

const login = { id: Output.literal("role"), url: Output.literal(Redacted.make("postgres://role")) }

const fakeConnection = (id: string) => Cloudflare.Hyperdrive.Connection.lookup({ hyperdriveId: id })

const prdDb = (): MapleDbResources => ({
	branch: Output.literal("main"),
	hyperdrives: {
		api: fakeConnection("db-api"),
		ai: fakeConnection("db-ai"),
		alerting: fakeConnection("db-alerting"),
		pollers: fakeConnection("db-pollers"),
		"security-audit": fakeConnection("db-api"),
		"chat-bot": fakeConnection("db-api"),
	},
	ingest: login,
	electric: undefined,
})

describe("declared MAPLE_DB", () => {
	it("binds each consumer's Hyperdrive config as MAPLE_DB without synthetic ordering vars", () => {
		const db = prdDb()
		for (const consumer of CONSUMERS) {
			const env = mapleDbEnv(db, consumer)
			expect.soft(env?.[MAPLE_DB_BINDING]?.Type, String(consumer)).toBe("Cloudflare.Hyperdrive")
			expect.soft(env && "MAPLE_DB_BRANCH" in env, String(consumer)).toBe(false)
		}
		expect(mapleDbEnv(db, "ai")?.[MAPLE_DB_BINDING]?.LogicalId).toBe("db-ai")
		expect(mapleDbEnv(db, "pollers")?.[MAPLE_DB_BINDING]?.LogicalId).toBe("db-pollers")
	})

	it("returns undefined when no declared database is present (dev managed mode)", () => {
		expect(mapleDbEnv(undefined, "api")).toBeUndefined()
	})
})
