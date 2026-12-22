import { expect, it } from "vitest"
import { AppRoute, hrefOf } from "../../../route"
import { sessionsSearch } from "./ToolView"

it("Open in Sessions keeps the tool page's filters", () => {
	const href = (search: Parameters<typeof sessionsSearch>[0]["search"]) =>
		hrefOf(AppRoute.AgentSessions({ search: sessionsSearch({ toolName: "run_sql", search }) }))
	expect(decodeURIComponent(href({}))).toBe('/agent-sessions?tools=["run_sql"]')
	expect(decodeURIComponent(href({ service: "api", env: "production", model: "opus" }))).toBe(
		'/agent-sessions?services=["api"]&environments=["production"]&models=["opus"]&tools=["run_sql"]',
	)
})
