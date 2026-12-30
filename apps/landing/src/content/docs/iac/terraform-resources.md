---
title: "Maple Terraform provider resources"
description: "Every resource and data source in the Maple Terraform provider, status pages included: arguments, read-only attributes, import IDs and update behavior."
group: "Infrastructure as Code"
order: 4
icon: "terraform"
navLabel: "Terraform resources"
---

This page lists the resources the `mapletechlabs/maple` provider manages. If you are new to the provider, start with the [Terraform quick start](/docs/iac/terraform).

| Resource                                                | Lifecycle                                                           | Import ID |
| ------------------------------------------------------- | ------------------------------------------------------------------- | --------- |
| [`maple_dashboard`](#maple_dashboard)                   | Create, update in place, delete                                     | `dash_…`  |
| [`maple_alert_destination`](#maple_alert_destination)   | Create, update in place, delete. Changing `type` replaces it        | `dest_…`  |
| [`maple_alert_rule`](#maple_alert_rule)                 | Create, update in place, delete                                     | `alrt_…`  |
| [`maple_escalation_chain`](#maple_escalation_chain)     | Create, update in place, delete                                     | `esc_…`   |
| [`maple_oncall_schedule`](#maple_oncall_schedule)       | Create, update in place, delete                                     | `onc_…`   |
| [`maple_maintenance_window`](#maple_maintenance_window) | Create, update in place, delete                                     | `mw_…`    |
| [`maple_slo`](#maple_slo)                               | Create, update in place, delete                                     | `slo_…`   |
| [`maple_uptime_monitor`](#maple_uptime_monitor)         | Create, update in place, delete. Changing `config.type` replaces it | `upm_…`   |
| [`maple_status_page`](#maple_status_page)               | Create, update in place, delete                                     | `stp_…`   |
| [`maple_scrape_target`](#maple_scrape_target)           | Create, update in place, delete. Changing `target_type` replaces it | `scrp_…`  |
| [`maple_source`](#maple_source)                         | Create, update in place, delete. Changing `platform` replaces it    | `src_…`   |
| [`maple_ingest_rule`](#maple_ingest_rule)               | Create, update in place, delete                                     | `irule_…` |
| [`maple_attribute_mapping`](#maple_attribute_mapping)   | Create, update in place, delete                                     | `amap_…`  |
| [`maple_api_key`](#maple_api_key)                       | Create, roll, revoke. Any other change replaces the key             | `key_…`   |
| [`maple_ingest_keys`](#maple_ingest_keys)               | Data source                                                         |           |

Attribute names are the API's `snake_case` wire names, as the [interactive API reference](https://api.maple.dev/v2/docs) documents the matching create endpoint. Attributes marked **default** take Maple's value when you leave them out, and keep their last value if you remove them later. The exceptions are on `maple_status_page`: `show_powered_by`, `auto_incidents`, `theme` and a component's `show_uptime` have fixed defaults, so removing one resets it to that default. Every other optional attribute is cleared in Maple when you remove it.

## maple_dashboard

```hcl
resource "maple_dashboard" "checkout" {
  name        = "Checkout"
  description = "Golden signals for the checkout flow"
  tags        = ["checkout"]
  time_range  = jsonencode({ type = "relative", value = "12h" })
  widgets = jsonencode([
    {
      id            = "error-rate"
      visualization = "chart"
      data_source   = { kind = "route", endpoint = "traces_timeseries" }
      display       = { title = "Error rate" }
      layout        = { x = 0, y = 0, w = 6, h = 4 }
    },
  ])
}
```

| Argument                   | Type         | Notes                                                                                             |
| -------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| `name`                     | string       | Required                                                                                          |
| `description`              | string       |                                                                                                   |
| `tags`                     | list(string) |                                                                                                   |
| `time_range`               | JSON         | **default**. `{ type = "relative", value = "12h" }` or an absolute `start_time` and `end_time`    |
| `widgets`                  | JSON         | List of widget documents                                                                          |
| `sections`                 | JSON         | Widgets join one with `section_id` and `tab_id`; their `layout` is relative to the section's grid |
| `variables`                | JSON         | List of dashboard variables                                                                       |
| `refresh_interval_seconds` | number       | 0, 5, 10, 30, 60, 300 or 900                                                                      |

The easiest way to get widget documents is to build the dashboard in Maple and [import it](/docs/iac/terraform#bring-existing-configuration-under-terraform). See [Build dashboards](/docs/dashboards/build-dashboards).

## maple_alert_destination

A notification channel that alert rules and uptime monitors deliver to. The fields depend on `type`:

| `type`            | Fields                                                        |
| ----------------- | ------------------------------------------------------------- |
| `pagerduty`       | `integration_key`                                             |
| `webhook`         | `url`, optional `signing_secret`                              |
| `discord`         | `webhook_url`                                                 |
| `telegram`        | `bot_token`, `chat_id`                                        |
| `google-chat`     | `webhook_url`                                                 |
| `microsoft-teams` | `webhook_url` (a Teams Workflows webhook)                     |
| `incident-io`     | `alert_source_config_id`, `token`                             |
| `linear`          | `team_id` (a team in the Linear workspace connected in Maple) |
| `email`           | `member_user_ids`                                             |
| `chat`            | `workspace_id` of a linked chat workspace, `channel_id`       |

Every type also takes `name` (required) and `enabled` (**default** `true`). Credentials are write-only: Terraform sends the value from your configuration on every update and cannot see changes made in Maple. Read-only: `summary`, `channel_label`.

See [Notification destinations](/docs/alerting/notification-destinations).

## maple_alert_rule

```hcl
resource "maple_alert_rule" "checkout_latency" {
  name           = "Checkout p95 latency"
  signal_type    = "p95_latency"
  comparator     = "gt"
  window_minutes = 10
  service_names  = ["checkout"]
  thresholds = jsonencode([
    { severity = "warning", value = 800, destination_ids = [maple_alert_destination.team.id] },
    { severity = "critical", value = 2000, destination_ids = [maple_alert_destination.oncall.id] },
  ])
}
```

| Argument                                                                                                             | Type           | Notes                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------- |
| `name`                                                                                                               | string         | Required, unique in the organization                                                                      |
| `signal_type`                                                                                                        | string         | Required. `error_rate`, `p95_latency`, `p99_latency`, `apdex`, `throughput`, `builder_query`, `raw_query` |
| `comparator`                                                                                                         | string         | Required. `gt`, `gte`, `lt`, `lte`, `eq`, `neq`, `between`, `not_between`                                 |
| `window_minutes`                                                                                                     | number         | Required, up to 1440                                                                                      |
| `severity`, `threshold`                                                                                              | string, number | **default**. One threshold. Error rates are 0 to 1 ratios                                                 |
| `thresholds`                                                                                                         | JSON           | **default**. Tiers of `{ severity, value, upper, recovery_value, destination_ids, escalation_chain_id }`  |
| `threshold_upper`                                                                                                    | number         | Upper bound for `between` and `not_between`                                                               |
| `destination_ids`                                                                                                    | list(string)   | **default**. `dest_…` IDs                                                                                 |
| `service_names`, `exclude_service_names`, `environments`, `group_by`                                                 | list(string)   | Scope and split the rule                                                                                  |
| `tags`                                                                                                               | set(string)    | Up to 20, lowercase                                                                                       |
| `notes`                                                                                                              | string         | Included in notifications                                                                                 |
| `enabled`, `alert_on_no_data`                                                                                        | bool           | **default**                                                                                               |
| `minimum_sample_count`, `consecutive_breaches_required`, `consecutive_healthy_required`, `renotify_interval_minutes` | number         | **default**                                                                                               |
| `evaluation_interval_minutes`, `breaches_out_of`                                                                     | number         |                                                                                                           |
| `apdex_threshold_ms`                                                                                                 | number         | `apdex` rules                                                                                             |
| `query_builder_draft`                                                                                                | JSON           | `builder_query` rules                                                                                     |
| `raw_query_sql`, `raw_query_reducer`                                                                                 | string         | `raw_query` rules                                                                                         |
| `notification_template`                                                                                              | JSON           | Custom `title` and `body`, optional per-channel `overrides`                                               |

Maple checks the signal-specific fields against `signal_type` when you apply. See [Alert rules](/docs/alerting/alert-rules).

## maple_escalation_chain

Who gets notified, in order, until someone acknowledges an incident. Attach the chain to an alert rule with `escalation_chain_id` in `thresholds`:

```hcl
resource "maple_oncall_schedule" "checkout" {
  name      = "Checkout"
  time_zone = "Europe/Berlin"
  layers = jsonencode([{
    name         = "Primary"
    participants = ["user_2abc…", "user_2def…"]
    rotation     = { kind = "weekly", handoff_weekday = "mon", handoff_time = "09:00" }
    starts_at    = "2027-01-04T08:00:00Z"
  }])
}

resource "maple_escalation_chain" "checkout" {
  name = "Checkout on-call"
  steps = jsonencode([
    {
      targets      = [{ type = "schedule", schedule_id = maple_oncall_schedule.checkout.id }]
      wait_minutes = 10
    },
    {
      targets      = [{ type = "destination", destination_id = maple_alert_destination.oncall.id }]
      wait_minutes = 15
    },
  ])
}
```

| Argument       | Type   | Notes                                                                                                                                  |
| -------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `name`         | string | Required                                                                                                                               |
| `steps`        | JSON   | Required. A target is `{ type = "destination", destination_id }`, `{ type = "user", user_id }` or `{ type = "schedule", schedule_id }` |
| `repeat_count` | number | **default** `0`. Extra passes over the whole chain                                                                                     |
| `description`  | string |                                                                                                                                        |

## maple_oncall_schedule

An on-call rotation, as in the example above. Overrides are managed in Maple.

| Argument            | Type   | Notes                                                                                                                                 |
| ------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `time_zone` | string | Required. The time zone is an IANA name                                                                                               |
| `layers`            | JSON   | Required, bottom first. `{ name, participants, rotation, starts_at, restrictions }`. `rotation.kind` is `daily`, `weekly` or `custom` |
| `description`       | string |                                                                                                                                       |

## maple_maintenance_window

```hcl
resource "maple_maintenance_window" "database" {
  name     = "Weekend database maintenance"
  matchers = jsonencode({ services = ["postgres"] })
  schedule = jsonencode({
    type             = "weekly"
    time_zone        = "Europe/Berlin"
    days             = ["sat"]
    start_time       = "02:00"
    duration_minutes = 90
  })
}
```

| Argument   | Type   | Notes                                                                 |
| ---------- | ------ | --------------------------------------------------------------------- |
| `name`     | string | Required                                                              |
| `matchers` | JSON   | Required. `rule_ids`, `tags`, `services`, `environments`              |
| `schedule` | JSON   | Required. Weekly as above, or `{ type = "once", starts_at, ends_at }` |
| `reason`   | string |                                                                       |
| `enabled`  | bool   | **default** `true`                                                    |

## maple_slo

```hcl
resource "maple_slo" "checkout" {
  name           = "Checkout availability"
  service_name   = "checkout"
  sli            = jsonencode({ type = "availability" })
  target_percent = 99.9
  alerting       = jsonencode({ critical_destination_ids = [maple_alert_destination.oncall.id] })
}
```

| Argument               | Type         | Notes                                                                                                                                           |
| ---------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `service_name` | string       | Required                                                                                                                                        |
| `sli`                  | JSON         | Required. `{ type = "availability" }` or `{ type = "latency", threshold_ms }`, with `threshold_ms` 50, 100, 250, 500, 1000, 2500, 5000 or 10000 |
| `target_percent`       | number       | Required                                                                                                                                        |
| `window_days`          | number       | **default** `30`. Also `7`, `28`                                                                                                                |
| `environments`         | list(string) | Only count these                                                                                                                                |
| `alerting`             | JSON         | **default**. Burn rate alerts: `enabled`, `critical_destination_ids`, `warning_destination_ids`                                                 |
| `description`          | string       |                                                                                                                                                 |

Read-only: `alert_rule_id`.

## maple_uptime_monitor

```hcl
resource "maple_uptime_monitor" "nightly_backup" {
  name = "Nightly backup"
  config = jsonencode({
    type          = "heartbeat"
    schedule      = { type = "cron", expression = "0 3 * * *", timezone = "Europe/Berlin" }
    grace_seconds = 900
  })
  destination_ids = [maple_alert_destination.oncall.id]
}
```

| Argument           | Type         | Notes                                                                                                            |
| ------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| `name`             | string       | Required                                                                                                         |
| `config`           | JSON         | Required. `type` is `http`, `tcp`, `dns`, `multistep` or `heartbeat`; see below                                  |
| `interval_seconds` | number       | **default**. 30 to 3600                                                                                          |
| `failures_to_down` | number       | **default**. 1 to 10                                                                                             |
| `service_name`     | string       | Attach the monitor to a service                                                                                  |
| `enabled`          | bool         | **default** `true`                                                                                               |
| `destination_ids`  | list(string) | Notified when the monitor goes down or recovers; empty still opens inbox incidents without sending notifications |

| `config.type` | Fields                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| `http`        | `url`, optional `method` (`GET`, `HEAD`, `POST`), `headers`, `body`, `assertions`, `timeout_ms`                  |
| `tcp`         | `host`, `port`, optional `timeout_ms`                                                                            |
| `dns`         | `hostname`, `record_type` (`A`, `AAAA`, `CNAME`, `MX`, `TXT`, `NS`), optional `expected`                         |
| `heartbeat`   | `schedule` (`{ type = "interval", seconds }` or `{ type = "cron", expression, timezone }`), `grace_seconds`      |
| `multistep`   | `steps` (1 to 10 requests, run in order), optional `timeout_ms` for the whole run (1000 to 60000, default 30000) |

Each `multistep` step takes a `name` (unique in the monitor), `url`, optional `method` (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`; default `GET`), `headers`, `body` (not for `GET` or `HEAD`), `assertions` and `extract`. `extract` lists up to 20 values to read from the response, each `{ name, from }` where `from` is `{ type = "json_path", path }` (for example `checks[0].status`) or `{ type = "header", name }`. Later steps use an extracted value as `{{name}}` in their URL, headers and body. A failed step ends the run.

```hcl
resource "maple_uptime_monitor" "checkout_flow" {
  name = "Checkout API flow"
  config = jsonencode({
    type = "multistep"
    steps = [
      {
        name    = "Create order"
        method  = "POST"
        url     = "https://api.example.com/orders"
        body    = jsonencode({ sku = "test" })
        extract = [{ name = "order_id", from = { type = "json_path", path = "id" } }]
      },
      { name = "Read order", url = "https://api.example.com/orders/{{order_id}}" },
    ]
  })
}
```

Read-only: `kind`, `heartbeat_url` (the URL a heartbeat job pings), `alert_rule_id`. See [Uptime monitoring](/docs/alerting/uptime-monitoring) and [Heartbeat monitors](/docs/alerting/heartbeat-monitors).

## maple_status_page

Needs provider version 0.2 or later.

```hcl
resource "maple_status_page" "acme" {
  name          = "Acme Status"
  slug          = "acme-status"
  support_url   = "https://acme.example/support"
  logo_url      = "data:image/png;base64,${filebase64("logo.png")}"
  theme         = { preset = "midnight", accent = "#a5b4fc" }
  custom_domain = "status.acme.example"

  components = [
    # Any monitor you declare, e.g. an http maple_uptime_monitor named "api".
    { name = "API", monitor_id = maple_uptime_monitor.api.id },
    { name = "Docs", group = "Websites", show_uptime = false },
  ]
}
```

| Argument                                                                | Type         | Notes                                                                                                                                        |
| ----------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `slug`                                                          | string       | Required. The page is served at `/s/<org key>/<slug>`                                                                                        |
| `description`, `website_url`, `support_url`, `privacy_url`, `terms_url` | string       | Page text and links                                                                                                                          |
| `logo_url`, `logo_dark_url`, `favicon_url`                              | string       | An https URL, or a base64 `data:image/...` URL of at most 128 KB                                                                             |
| `show_powered_by`                                                       | bool         | **default** `true`                                                                                                                           |
| `auto_incidents`                                                        | string       | **default** `off`. Also `draft`, `publish`                                                                                                   |
| `visibility`                                                            | string       | **default** `public`. Also `password`, `internal`                                                                                            |
| `theme`                                                                 | object       | **default**. `preset`, `appearance`, `accent`, `background`, `text`, `card`, `border`, `radius`, `font`. Unset fields take the default theme |
| `components`                                                            | list(object) | In display order: `name`, `description`, `group`, `monitor_id`, `manual_status`, `show_uptime` (**default** `true`)                          |
| `password`                                                              | string       | Sensitive, write-only. Needed for `visibility = "password"`                                                                                  |
| `custom_domain`                                                         | string       | Also serve the page on this hostname. Not allowed on an `internal` page                                                                      |

- Components are matched to the page's existing ones by name, so their IDs, incidents and uptime history survive reordering and edits. Renaming a component recreates it; leaving one out deletes it.
- When `manual_status` is unset, an override a responder sets during an incident stays: an apply does not undo it. Set `manual_status` to manage the override from Terraform.
- The wording, impact and delay of [automatic incidents](/docs/alerting/status-pages#automatic-incidents-from-monitors) are set in the dashboard or the API. An apply keeps them.
- A new page is published once it is fully configured, so a half-made page is never served.

Read-only: `components[*].id` (`stc_…`, for incidents posted through the API), `custom_domain_cname_target` and `custom_domain_dns_records` (a list of `{ type, name, value, purpose }` to create at your DNS provider). These read-only values exist once the page does, so on the first run apply the page with `-target` before the records that use them.

Incidents are operational and are not managed by Terraform. See [Status pages](/docs/alerting/status-pages).

## maple_scrape_target

```hcl
resource "maple_scrape_target" "node_exporter" {
  name                    = "node-exporter"
  url                     = "https://metrics.example.com/metrics"
  scrape_interval_seconds = 30
  auth_type               = "bearer"
  auth_credentials        = jsonencode({ token = var.metrics_token })
}
```

| Argument                                               | Type                 | Notes                                                                                                                   |
| ------------------------------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `name`                                                 | string               | Required                                                                                                                |
| `url`                                                  | string               | **default**. The metrics endpoint                                                                                       |
| `target_type`                                          | string               | **default** `prometheus`. Also `planetscale`, `supabase`                                                                |
| `scrape_interval_seconds`                              | number               | **default**. 5 to 300                                                                                                   |
| `auth_type`                                            | string               | **default** `none`. Also `bearer`, `basic`, `token`, `planetscale_oauth`, `supabase_oauth`                              |
| `auth_credentials`                                     | string               | Write-only JSON: `{ token }` for `bearer`, `{ username, password }` for `basic`, `{ tokenId, tokenSecret }` for `token` |
| `labels_json`                                          | string               | Extra labels, as a JSON object string                                                                                   |
| `service_name`                                         | string               | `service.name` for the scraped series                                                                                   |
| `organization`, `include_branches`, `exclude_branches` | string, list(string) | `planetscale` targets                                                                                                   |
| `enabled`                                              | bool                 | **default** `true`                                                                                                      |

See [Prometheus](/docs/integrations/prometheus).

## maple_source

A source of telemetry with its own ingest token:

```hcl
resource "maple_source" "checkout_staging" {
  name                = "Checkout staging"
  platform            = "nodejs"
  allowed_signals     = ["traces", "logs"]
  resource_attributes = jsonencode([{ key = "deployment.environment", value = "staging", mode = "set" }])
}
```

| Argument              | Type         | Notes                                                                      |
| --------------------- | ------------ | -------------------------------------------------------------------------- |
| `name`                | string       | Required                                                                   |
| `platform`            | string       | Required, such as `opentelemetry`, `nodejs` or `kubernetes`                |
| `allowed_signals`     | list(string) | `traces`, `logs`, `metrics`, `sessions`, `events`. Unset allows all        |
| `rate_limit_rps`      | number       | Requests per second                                                        |
| `resource_attributes` | JSON         | `{ key, value, mode }`. `set` overwrites, `default` fills in a missing one |
| `expires_at`          | string       | When the token stops working                                               |
| `description`         | string       |                                                                            |

Read-only: `key_prefix` and `secret` (sensitive, stored in state). The API returns the token once, so an imported source has no `secret`. To rotate it, replace the resource.

## maple_ingest_rule

A rule applied before telemetry is stored or billed:

```hcl
resource "maple_ingest_rule" "drop_debug" {
  name       = "Drop debug logs"
  signals    = ["logs"]
  conditions = jsonencode([{ field = "severity", op = "lt", value = "info" }])
  action     = jsonencode({ type = "drop", keep_percent = 0 })
}
```

| Argument     | Type         | Notes                                                |
| ------------ | ------------ | ---------------------------------------------------- |
| `name`       | string       | Required                                             |
| `signals`    | list(string) | Required. `traces`, `logs`, `metrics`                |
| `action`     | JSON         | Required. `type` is `drop`, `redact` or `parse`      |
| `conditions` | JSON         | All must match. Unset matches everything             |
| `position`   | number       | **default** last. Order among redact and parse rules |
| `enabled`    | bool         | **default** `true`                                   |

## maple_attribute_mapping

Copies or renames an attribute as telemetry arrives:

```hcl
resource "maple_attribute_mapping" "tenant" {
  name           = "Tenant ID"
  source_context = "span" # or "resource"
  source_key     = "tenant"
  target_key     = "tenant.id"
  operation      = "move" # or "copy"
}
```

It also takes `enabled` (**default** `true`).

## maple_api_key

| Argument             | Type         | Notes                                                                       |
| -------------------- | ------------ | --------------------------------------------------------------------------- |
| `name`               | string       | Required                                                                    |
| `description`        | string       |                                                                             |
| `scopes`             | list(string) | For example `dashboards:read`, `alerts:write`. Unset means full access      |
| `kind`               | string       | **default** `standard`. Also `mcp`                                          |
| `expires_in_seconds` | number       | Unset means the key does not expire                                         |
| `rotate`             | string       | Any value. Changing it [rolls the key](/docs/iac/terraform#rotate-api-keys) |

Changing anything but `rotate` revokes the key and creates a new one. Read-only: `secret` (sensitive, stored in state), `key_prefix`, `expires_at`. Destroying the resource revokes the key.

## maple_ingest_keys

```hcl
data "maple_ingest_keys" "this" {}
```

Read-only: `public_key` and `private_key` (both sensitive), `public_rotated_at`, `private_rotated_at`. Needs an API key created by an engineer or admin. See [Authentication](/docs/reference/authentication).
