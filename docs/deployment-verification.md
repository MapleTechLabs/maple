# Verify an Alchemy deployment

## Run the demos

Run these commands from the Maple repository root in a fresh checkout.

```sh
bun install --frozen-lockfile
bun run --cwd packages/effect-sdk build
bun run --cwd packages/alchemy-maple build
bun run deployments:demo
bun run deployments:lab
```

The CLI demo starts an in-memory Postgres database and the real v2 deployment routes on a temporary loopback port. It records a successful graph, a failed update and a release-only CLI record. Look for the changed Worker version, the new SEARCH binding and the search resource left updating. It closes the server and database when done. No hosted account, deployment or CI token is needed.

The lab runs the web app with synthetic records and telemetry. The fixtures are independent of the CLI database. Try these paths while the lab is running.

1. [Partial rollout](http://localhost:4713/lab/deployments?item=failed) shows a failed stack with three services reporting their target. Compare shop-api with shop-web, open TimeoutError, then go back and expand the revision update. Under resource mappings, check the archive bucket with no recorded binding.
2. Select [a successful run with a regression](http://localhost:4713/lab/deployments?item=changed) or the [first snapshot](http://localhost:4713/lab/deployments?item=first). Check the added search binding and baseline behavior. The bottom controls also cover release-only, empty, access denied and failure states.
3. [Service overview](http://localhost:4713/lab/service-runtimes?item=overview) shows the recorded start and the first traffic sighting on the charts. Open the fleet/prd badge to see the associated deployment.
4. In the [service map](http://localhost:4713/lab/service-map-runtimes?item=loaded), open **Deployment wiring** and expand **fleet/prd**. The fleet-web call to fleet-gateway appears in both the recorded bindings and traces. The gateway binds fleet-search, which has no spans. Calls to the Cloud Run API appear only in traces. Close the dialog. Check the confirmation beside the fleet-web to fleet-gateway call rate, the **GATEWAY** declaration link, the dashed **SEARCH** arrow to a card with no spans, and two **Observed only** calls. Open **SEARCH** and verify it goes to fleet/prd. Return to the map and hover over the release on fleet-web. Check for one confirmed and one observed-only connection, then follow the link to the fleet/prd deployment.
5. Open [Services](http://localhost:4713/lab/services?item=list) or [a mixed deployment](http://localhost:4713/lab/deployments?item=fleet) to compare provider labels. In the [Worker overview](http://localhost:4713/lab/service-runtimes?item=rollout&service=shop-api), follow **Declared in Alchemy** back to the snapshot. **Runs on** lists resources observed through integrations. A failed deployment can declare a resource even if it never served traffic.
6. In [cost attribution](http://localhost:4713/lab/cost?item=link-service), choose **Use fleet-web from deployment wiring**. Edit the service or confirm. Fixture writes have no effect on a workspace.

The lab models specific interactions. Links beyond the fixture pages can lead to normal workspace routes. To experiment with the API manually, run `bun apps/api/scripts/deployments-local.ts` in a separate terminal. It prints local credentials for a persistent sandbox. Use those exports only in a dedicated shell. To inspect a CLI request without sending anything, run

```sh
bun apps/cli/src/bin.ts deployments record --stack shop --stage prd \
  --environment production --release 816be19 --service shop-api --dry-run
```

## Record a stack

Enable the `deployments` feature flag for the workspace. To see the recorded runs in the dashboard, use an account with workspace-wide `deployments:read` access. In the environment that runs Alchemy, set `MAPLE_API_KEY` to an API key with the `deployments:write` scope. The recorder also accepts `MAPLE_API_TOKEN` as a fallback. For self-hosted Maple, set `MAPLE_API_URL` to your API base URL. Without a key, the recorder logs a warning and skips recording. The deploy can still succeed.

Configure the state wrapper with service names that exactly match OpenTelemetry. Set `region` only when the service emits a matching `maple.region` resource attribute. Maple’s production ingest service uses `MAPLE_REGION` for its own telemetry. Other services must supply their own attribute. Use full commit revisions when spans report full revisions.

```ts
Maple.recordDeploys(Cloudflare.state(), {
	stages: ["prd-eu"],
	environment: "production",
	region: "eu",
	services: { api: "shop-api", search: "shop-search" },
	release: stackCommit,
	releases: { search: searchCommit },
})
```

The keys in `services` and `releases` are Alchemy resource FQNs. No secrets or resource props are needed. The API unions explicit service names and mapped resources for new records. Existing snapshots remain unchanged. Upgrade the receiving API before the dashboard and recorder. The dashboard uses `has_snapshot` and the snapshot filters to find historical wiring. Older APIs reject snapshots that include the new Worker account ID. The fields live in the existing snapshot JSON.

## Interpret the evidence

- A stack outcome records what Alchemy reported. A partial rollout requires a failed run and a target revision observed after it that was absent from a versioned baseline. When the target was already live or the baseline lacks revision data, **Failed deploy · target revision observed** means traffic reached the target, but the evidence cannot establish which attempt shipped it.
- Two equal windows cover up to 15 minutes each. They exclude the run, shorten to elapsed time and stop at adjacent attempts of the same stack and stage in the recent list. Finish time anchors both sides if no start was supplied. Refresh to include newly arrived spans.
- The target share uses spans carrying a real `vcs.ref.head.revision`. Errors and p95 use all matching spans for the service, environment and optional `maple.region`. These are span metrics, so traffic mix and sampling can affect the comparison. A change does not establish cause.
- Health needs at least 50 spans per side. The error flag requires a doubling and at least 0.5 percentage points. The latency flag requires at least 25% and 10 ms. Up to three new `error.type` values link to traces when the baseline has at most 20 distinct types. Missing traffic or revision tags leave the rollout unverified.
- The service map resolves a Worker binding across stacks when the Cloudflare account ID, environment, region and Worker name identify one target. Older snapshots without account IDs still show bindings within the same stack.
- Service charts and comparison windows use the latest 100 records. In **Declared in Alchemy**, the service page loads three matching snapshots at a time. Use the load button to see additional stacks. The map, Services list and cost dialog inspect up to eight stacks and stages. The API filters by the requested environments and end time before selecting the latest snapshot for each stack and stage. Unobserved calls and unbound resources warrant investigation. Outside clients, sampling and missing instrumentation can all explain gaps. A unique exact resource match suggests an owner for confirmation.
- The MCP tool `service_deployments` returns up to five recorded attempts when deployment access permits. It filters by service, environment and time before taking the latest matches. The response sets `recordedTruncated` when there are more. If individual deployment details cannot be read, `recordedReadFailures` counts the missing attempts and the others remain visible. A failed list request sets `recordedUnavailable`. Try asking which services served a new revision during a failed rollout and what bindings changed. The tool's version rollups group by service and environment. Use the deployment page for regional verification.
