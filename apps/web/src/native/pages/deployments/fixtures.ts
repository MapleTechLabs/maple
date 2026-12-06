// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Deployments page on fixture data, for its tests and lab entries: no API. */
import type { V2Deployment } from "@maple/domain/http/v2"
import { Component } from "effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { DeploymentStorageError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, Layer } from "effect"
import { deploymentDetail, deploymentsList } from "../../../lab/deployments-fixture"
import { appRequestsLayer } from "../../app-requests"
import { ListDeployments, ReadDeployment } from "../../queries/deployments"
import { ReadSessionGrants } from "../../queries/session-grants"
import { type FixtureGrants, grantsLayer } from "../security/fixtures"
import { DeploymentsPageNoDeps } from "./DeploymentsPage"
import { RetryDeployments } from "./messages"

export type DeploymentsFixture = Readonly<{
	/** `no-access` is a custom role holding only `telemetry:read`, so it is denied. */
	grants: FixtureGrants | "no-access"
	/** The list's answer; `null` never answers (still loading). */
	list: Effect.Effect<ReadonlyArray<V2Deployment>, LoadFailure> | null
	/** The URL's `?id=`, when the state opens a deploy other than the newest. */
	id?: string | undefined
}>

const readFailed = toLoadFailure(
	new DeploymentStorageError({ message: "Deployments are temporarily unavailable" }),
)

const fixtureData = ({ grants, list }: DeploymentsFixture) =>
	Layer.mergeAll(
		grants === "no-access"
			? ReadSessionGrants.toLayer(() =>
					Effect.succeed<ReadonlyArray<Policy.Permission>>(["telemetry:read"]),
				)
			: grantsLayer(grants),
		ListDeployments.toLayer(() => list ?? Effect.never),
		ReadDeployment.toLayer(({ id }) => {
			const detail = deploymentDetail(id)
			return detail === undefined ? Effect.fail(readFailed) : Effect.succeed(detail)
		}),
		RetryDeployments.toLayer(() => Effect.void),
	)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const deploymentsIslandFixturePage = (fixture: DeploymentsFixture) =>
	DeploymentsPageNoDeps.pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

const loaded = Effect.succeed(deploymentsList)
const [failedDeploy, releaseOnly, changed, first] = deploymentsList

/** Each state the page draws, as the lab names it. */
export const DEPLOYMENTS_STATES: ReadonlyArray<readonly [string, DeploymentsFixture]> = [
	["changed", { grants: "admin", list: loaded, id: changed?.id }],
	["failed", { grants: "admin", list: loaded, id: failedDeploy?.id }],
	["first", { grants: "admin", list: loaded, id: first?.id }],
	["release-only", { grants: "admin", list: loaded, id: releaseOnly?.id }],
	["empty", { grants: "admin", list: Effect.succeed([]) }],
	["no-access", { grants: "no-access", list: null }],
	["error", { grants: "admin", list: Effect.fail(readFailed) }],
]
