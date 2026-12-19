// Where each OAuth provider's flow stands for its status (Cloudflare, Supabase, GitHub, Railway): what
// unlocks Continue on each step and how Go live reads. Ported from `page/sources/new/*-flow.scene.test.ts`.
import * as Policy from "@maple/domain/policy"
import * as AsyncData from "@maple/views/data/async-data"
import { expect, it } from "vitest"
import { canContinue } from "./flow"
import { INTEGRATIONS_NOW } from "../../integrations/fixture-data"
import type { ProviderCardProps } from "../../integrations/detail/provider-card"
import { RAILWAY_CONNECTED } from "../../integrations/detail/piece-states"
import { cloudflareFlowSpec } from "../../integrations/providers/cloudflare-flow"
import {
	CF_ABSENT,
	CF_LIVE,
	CF_NEEDS_ACCESS,
	CF_REVOKED,
} from "../../integrations/providers/cloudflare-fixtures-data"
import { initCloudflareCard } from "../../integrations/providers/cloudflare-model"
import { githubFlowSpec } from "../../integrations/providers/github-flow"
import { initGithubCard } from "../../integrations/providers/github-model"
import { GITHUB_STATUSES } from "../../integrations/providers/github-states"
import { railwayFlowSpec } from "../../integrations/providers/railway-flow"
import { initRailwayCard } from "../../integrations/providers/railway-model"
import { supabaseFlowSpec } from "../../integrations/providers/supabase-flow"
import { initSupabaseCard } from "../../integrations/providers/supabase-model"
import {
	SUPABASE_CONNECTED,
	SUPABASE_NOT_CONFIGURED,
	SUPABASE_REVOKED,
} from "../../integrations/providers/supabase-states"

const props = (integration: string): ProviderCardProps => ({
	integration,
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: false, isPending: false },
	connectedVersion: 0,
})

const cloudflare = (status: typeof CF_LIVE | null) =>
	cloudflareFlowSpec({
		props: props("cloudflare"),
		model: initCloudflareCard({ connects: 0, attempt: 0, closed: 0 }),
		status,
		usage: null,
		nowMs: INTEGRATIONS_NOW,
	})

const supabase = (status: typeof SUPABASE_CONNECTED | null) =>
	supabaseFlowSpec({
		props: props("supabase"),
		model: initSupabaseCard(),
		status,
		metrics: { key: null, data: AsyncData.Loading() },
		nowMs: INTEGRATIONS_NOW,
	})

const github = (status: (typeof GITHUB_STATUSES)[keyof typeof GITHUB_STATUSES] | null) =>
	githubFlowSpec({ props: props("github"), model: initGithubCard(), status })

it("OAuth providers' flow", () => {
	{
		// Cloudflare: before consent Continue stays locked; once authorized Connect names the account
		expect.soft(canContinue(cloudflare(null), "connect")).toBe(false)
		expect.soft(canContinue(cloudflare(CF_ABSENT), "connect")).toBe(false)
		const live = cloudflare(CF_LIVE)
		expect.soft(live.connected).not.toBeNull()
		expect.soft(canContinue(live, "connect")).toBe(true)
		expect.soft(live.stages).toEqual(["connect", "choose", "live"])
	}

	// Cloudflare: a grant without analytics access, or a revoked one, needs attention on Go live
	expect.soft(cloudflare(CF_NEEDS_ACCESS).live).toBe("attention")
	expect.soft(cloudflare(CF_REVOKED).live).toBe("attention")
	expect.soft(cloudflare(CF_LIVE).live).not.toBe("attention")

	// Supabase: before the grant, and without the OAuth app, Continue waits
	expect.soft(canContinue(supabase(null), "connect")).toBe(false)
	expect.soft(canContinue(supabase(SUPABASE_NOT_CONFIGURED), "connect")).toBe(false)

	{
		// Supabase: the grant names its organization; revoked access keeps Continue closed
		const connected = supabase(SUPABASE_CONNECTED)
		expect.soft(connected.connected).not.toBeNull()
		expect.soft(canContinue(connected, "connect")).toBe(true)
		expect.soft(canContinue(supabase(SUPABASE_REVOKED), "connect")).toBe(false)
	}
	{
		// GitHub: before install Continue stays locked; once installed Connect names the installation
		expect.soft(canContinue(github(null), "connect")).toBe(false)
		expect.soft(canContinue(github(GITHUB_STATUSES.absent), "connect")).toBe(false)
		const installed = github(GITHUB_STATUSES.connected)
		expect.soft(installed.connected).not.toBeNull()
		expect.soft(canContinue(installed, "connect")).toBe(true)
	}

	// GitHub: a failed repository sync needs attention; lost access is not connected
	expect.soft(github(GITHUB_STATUSES.connectedFailed).live).toBe("attention")
	expect.soft(github(GITHUB_STATUSES.deactivated).connected).toBeNull()

	{
		// Railway: a working token connects; without one the step waits for a token
		expect.soft(railwayFlowSpec(null, initRailwayCard()).connected).toBeNull()
		const connected = railwayFlowSpec(RAILWAY_CONNECTED, initRailwayCard())
		expect.soft(connected.connected).not.toBeNull()
		expect.soft(connected.stages).toEqual(["connect", "live"])
	}
})
