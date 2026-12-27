---
title: "Authentication and API keys"
description: "Reference for Maple credentials: public and private ingest keys, source tokens, scoped API keys, MCP OAuth, device tokens, and which endpoints accept each."
group: "Reference"
order: 1
navLabel: "Authentication"
---

Maple separates credentials into two groups: **write-only ingest credentials** (ingest keys and source tokens) for sending telemetry, and **API/client credentials** (API keys, MCP keys, OAuth tokens, device tokens, and dashboard session tokens) for reading data and managing your organization. Ingest credentials cannot read anything, and API credentials cannot send telemetry.

> Using [Maple Local](/docs/local-mode) or [self-hosted Maple](/docs/self-hosting#the-two-secrets)? Those use `MAPLE_LOCAL_INGEST_KEY` and `MAPLE_LOCAL_ACCESS_TOKEN` rather than the cloud keys below.

| Credential          | Prefix          | Where you get it                                          | What it can do                                 | Safe to ship in client code? |
| ------------------- | --------------- | --------------------------------------------------------- | ---------------------------------------------- | ---------------------------- |
| Public ingest key   | `maple_pk_`     | **Settings → Ingestion**                                  | Send telemetry                                 | Yes                          |
| Private ingest key  | `maple_sk_`     | **Settings → Ingestion**                                  | Send telemetry                                 | No                           |
| Source token        | `maple_src_`    | **Sources**, shown once when you connect a source         | Send the signals that source allows            | No                           |
| Public source token | `maple_src_pk_` | **Sources**, shown once when you connect a Browser source | Send the signals that source allows            | Yes                          |
| API key             | `maple_ak_`     | **Settings → Keys**                                       | REST API and MCP server, limited by its scopes | No                           |
| MCP key             | `maple_ak_`     | **Settings → MCP**                                        | MCP server only                                | No                           |
| OAuth token         |                 | Issued to an MCP client when you sign in                  | MCP server only                                | No                           |

Every credential belongs to one organization in one [region](/docs/reference/regions). A credential from the US region is rejected by the EU region, and the other way round.

## Which endpoint accepts what

| Endpoint                                                               | Accepts                                                                                                   |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Ingest, `https://ingest.maple.dev/v1/*`                                | Public or private ingest key, or a source token, as `Authorization: Bearer …` or `x-maple-ingest-key: …`  |
| REST API, `https://api.maple.dev/v2/*`                                 | API key, or a dashboard session token, as `Authorization: Bearer …`                                       |
| Prometheus API, `https://api.maple.dev/v2/metrics/prometheus/api/v1/*` | API key as `Authorization: Bearer …`, or Basic auth with any username and the API key as the password     |
| Mobile widgets, `https://api.maple.dev/v2/*`                           | Device token, as `Authorization: DPoP …` with a `DPoP` proof header (see [Device tokens](#device-tokens)) |
| MCP server, `https://api.maple.dev/mcp`                                | API key, MCP key or OAuth token, as `Authorization: Bearer …`                                             |

Use the EU hosts (`ingest.eu.maple.dev`, `api.eu.maple.dev`) for an EU organization.

## Ingest keys

Each organization has one public key and one private key. Both are shown under **Settings → Ingestion**, and both have the same permission: they can send traces, logs, metrics, product events and session replays to your organization. Neither can read data. Sources you connect can also get their own token; see [Source tokens](#source-tokens).

- Use the **public key** (`maple_pk_…`, labeled **Client**) in browsers, mobile apps and anything else you ship to end users. It will be visible to anyone who inspects your app, which is expected. The worst someone can do with it is send data to your organization.
- Use the **private key** (`maple_sk_…`, labeled **Server**) on servers, in the OpenTelemetry Collector and in CI. Keep it out of client bundles, so you can rotate the public key without touching your backend.

The public key also works on servers. The [maple-onboard](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-onboard) skill uses it everywhere so one key covers a repository; switch servers to the private key when you want to rotate the two separately.

Send the key on every request, either as `Authorization: Bearer maple_pk_…` or as `x-maple-ingest-key: maple_pk_…`. The `Bearer` prefix is case-insensitive. The [Ingest API](/docs/reference/ingest#authentication) page has the details.

To replace a key, click **Roll** next to it in **Settings → Ingestion**, or call `POST /v2/ingest_keys/public/roll` or `POST /v2/ingest_keys/private/roll`. The old key stops working within a minute, and what its senders send after that is rejected, so be ready to deploy the new one.

The literal key `MAPLE_TEST` is accepted and returns `200`, but the data is discarded. Use it in CI or example code.

## Source tokens

A source you connect under **Sources** can get its own ingest token, prefixed `maple_src_`. It is shown once, when the source is created, and is sent the same way as an ingest key. Telemetry sent with it is attributed to that source.

A **Browser** source gets a public source token, prefixed `maple_src_pk_`, which is made to ship in client code like the public ingest key. Keep every other source token out of client bundles.

A source token can also:

- **Allow only some signals**: `traces`, `logs`, `metrics`, `sessions` or `events`. Other signals are rejected with `403` `ingest_signal_not_allowed`.
- **Expire**: after its expiry it is rejected with `401` `ingest_key_expired`.
- **Be paused**: requests still get `200`, but the data is dropped, not stored or billed.
- **Carry a rate limit** in requests per second: over it, `429` `ingest_key_rate_limited`.

Manage source tokens on the source's page or through `/v2/sources`.

## API keys

Create API keys under **Settings → Keys**, or with `POST /v2/api_keys`. When you create one you choose:

| Field                        | Options                                               |
| ---------------------------- | ----------------------------------------------------- |
| **Name** and **Description** | Free text, to tell keys apart                         |
| **Expiration**               | Never, 7 days, 30 days, 90 days or 1 year             |
| **Access**                   | **Full access**, or **Restricted** to a set of scopes |

The key is shown once, when it is created. Store it then; Maple keeps only a hash. You can revoke a key or roll it (issue a new secret and revoke the old one) from the same page or with `POST /v2/api_keys/{id}/roll`.

A restricted key carries scopes of the form `<family>:read` or `<family>:write`, where the family is the first path segment under `/v2` (`dashboards`, `alerts`, `traces`, …). `write` implies `read`. The full list of families is in the [API reference](/docs/reference/api#scope-families). A member without **Manage all API keys** can only grant those families, and only the ones their [role](/docs/reference/roles) lets them use. A request outside a key's scopes fails with `403` and `code: "insufficient_scope"`, except `GET` and `POST /v2/agent_feedback`, which [accept any key](/docs/reference/api#scope-families).

`maple auth login` also creates an API key, described as "Created by maple auth login". The key is not limited to scopes, but it acts with the role of the member who approved the login. It expires after 90 days. See [Using the CLI with hosted Maple](/docs/reference/cli#using-the-cli-with-hosted-maple).

API requests are limited to 600 per 60 seconds per key. See [Limits](/docs/reference/limits).

## MCP keys and OAuth

An MCP client can authenticate in three ways:

- **An API key** from **Settings → Keys**, sent as `Authorization: Bearer maple_ak_…`.
- **An MCP key** from **Settings → MCP**. It has full access to the MCP tools and is rejected by the REST API.
- **OAuth**, for clients that support the MCP authorization flow. The client discovers Maple's authorization server from the endpoint URL, registers itself, and opens a browser sign-in. You pick the organization on the consent screen. Access tokens last 1 hour and are refreshed automatically. The client has to sign in again after 30 days without a refresh, and 90 days after the first sign-in at the latest. OAuth tokens only work on the MCP server.

The [MCP server](/docs/reference/mcp#connecting-a-client) page has client configuration examples.

## Device tokens

The Maple mobile app's Home Screen widgets use device-bound tokens instead of an API key. When you sign in to the app, it creates a signing key on the device and registers it. The widget then trades a signed `DPoP` proof ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)) for an access token at `POST /v2/device_tokens`, and sends it as `Authorization: DPoP <token>` together with a fresh `DPoP` proof header on every request.

- An access token lasts one hour and works only with proofs signed by the device's key, so a copy of the token alone authenticates nothing.
- Its scopes are set by the server: the widgets' reads, and acknowledging a page for a member who may respond to incidents.
- A registered device key expires 30 days after it was last registered, and 90 days after it was first registered at the latest.

Signing in the mobile app needs the **Connect devices and clients** permission. See [Roles and permissions](/docs/reference/roles).

## Dashboard session tokens and `x-maple-org-id`

The dashboard calls the REST API with the signed-in user's session token. You can do the same from a script, but API keys are the supported way to automate.

A user who belongs to several organizations can choose which one a `/v2` request acts on with the `x-maple-org-id` header. Maple checks that the user is a member of that organization and applies the user's role there. If the check fails, the request is rejected with `403`; it is never served under a different organization.

With an API key, the header may only name the key's own organization. Any other value is rejected.
