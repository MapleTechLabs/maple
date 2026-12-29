---
title: "Hosted status pages"
description: "Publish a hosted status page in Maple linked to your uptime checks, with incident updates, custom domains, private access, and RSS/JSON feeds."
group: "Alerting"
order: 5.7
navLabel: "Status pages"
---

A status page tells your customers whether your product works. It lists components, such as API and Dashboard, with their current status and up to 90 days of daily uptime bars. It also shows open incidents, planned maintenance and incidents resolved in the last 14 days.

Components can follow your [uptime checks](/docs/alerting/uptime-checks), so the page shows an outage when the checks fail. Maple serves the page separately from the dashboard, so it keeps showing its last published state when the rest of Maple is unreachable.

Status page incidents are public posts for customers. They are separate from the internal [incidents](/docs/alerting/incidents) that alert rules open.

## Create a page

You need the engineer or admin role in the organization.

1. Open **Status pages** in the sidebar (under **Reliability**) and click **New status page**.
2. Under **Page**, enter a **Name**, such as `Acme Status`. **Address** follows the name until you type your own slug.
3. Under **What's on it**, pick the uptime monitors to show. Each picked monitor becomes a component; rename or group it the way visitors should read it. To add more:
    - **Monitor a URL**: paste a URL and click **Monitor it**. Maple creates an uptime check that runs every minute and adds it as a component.
    - **Add a component without a monitor**: a component you update by hand.
4. Under **Look**, pick a preset and a **Mode** (**Auto**, **Light** or **Dark**). The preview on the right shows the page as visitors get it, with your monitors' real uptime.
5. Click **Publish page**, or **Save as draft** to keep it private.

Nothing is public until you publish. A draft page shows the banner "This page is a draft" in the editor until you click **Publish page**. After that, saved changes go out within a minute. **Open public page**, in the menu in the page header, opens the public page.

A page has four tabs: **Live page** (the page as visitors get it), **Incidents**, **Maintenance** and **Settings**. **Settings** has four sections:

- **Basic settings**: the name, address and description, the custom domain, who can view the page, and what happens when a monitor goes down.
- **Monitors**: the components on the page and their order.
- **Appearance**: branding, theme and links.
- **Advanced**: the break-glass token and **Page JSON**, the whole page as one config document.

## Components

Open **Settings → Monitors**. **Add monitors** adds components, and clicking one edits it:

- **Shown as**: the name visitors see.
- **Group**: components with the same group are listed under one heading.
- **Description**: a line under the name.
- **Driven by**: the uptime monitor behind the component, or **No monitor**.
- **Override status**: **Automatic**, or a fixed status: **Operational**, **Degraded**, **Partial outage**, **Major outage** or **Maintenance**.
- **Show uptime bars**: the daily bars and uptime percentage. Uptime bars need a monitor.

Picking another monitor on a published page keeps the past days: they show the previous monitor's uptime, and the new monitor counts from that day. To start the history over, remove the component and add it again.

A component's status is the worst of three inputs:

| Input                                   | Status it sets                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Its monitor is down                     | Major outage                                                                                                                   |
| **Override status**                     | The status you picked                                                                                                          |
| An active incident or maintenance on it | Impact None: Operational. Minor: Degraded. Major: Partial outage. Critical: Major outage. Maintenance in progress: Maintenance |

The banner at the top of the page shows the worst component status.

Each uptime bar is one UTC day of the component, colored by what happened that day:

| That day                                                                                        | Bar         |
| ----------------------------------------------------------------------------------------------- | ----------- |
| A Major or Critical incident on the component, or the monitor down for 1% of its checks or more | Outage      |
| A Minor incident, any shorter downtime, or 5% of checks or more failing without going down      | Degraded    |
| Maintenance on the component, with no other incident on it that day                             | Maintenance |
| Checks with no downtime (a few scattered failed checks included)                                | Operational |
| No checks and no incident                                                                       | No data     |

A day's tooltip gives the exact count of failed checks and names the incident or maintenance. Maintenance replaces what the checks say, since downtime it announced was planned. On Degraded and Outage days the bar is pale with a coloured strip at its foot, as tall as the part of the day that went wrong: the larger of the failed or down share of its checks and the part of the day an incident covered. An outage strip is never shorter than a third of the bar, so outages stay easy to spot. The uptime percentage is the share of checks that neither failed nor ran while the monitor was down.

The page shows "Live checks are delayed" with the time of the last known state, rather than looking green, in two cases:

- No publish has reached the page for 5 minutes.
- The page has monitored components and has had no new check result for 5 minutes.

**Remove from page** takes a component off the page. Its monitor keeps running.

## Incidents and maintenance notices

Org members can post to a status page; analysts cannot.

1. On the **Incidents** tab, click **Declare incident**. For maintenance, click **Schedule maintenance** on the **Maintenance** tab.
2. Pick the **Kind**: **Incident** or **Maintenance**.
3. Enter a **Title**, such as `Elevated API errors`, and pick the **Affected components**.
4. For an incident, set the **Status** and **Impact** (**None**, **Minor**, **Major** or **Critical**). For maintenance, set **Starts** and **Ends**, and choose whether it completes itself at the end or stays in progress until someone completes it.
5. Write the **Message**. It supports **bold**, _italic_, `code`, lists and links.
6. Click **Review**. The review step shows the post as it will appear and what changes on the page.
7. Click **Publish** (**Schedule** for maintenance), or **Save as draft**.

A draft is not on the public page. Open it from its tab and click **Publish** to put it on the page.

To follow up, open the incident and click **Post update**. Each update has a status and a message and also goes through **Review**. Use **Resolve** (**Complete** for maintenance) to close it, and **Edit details** to change the title, impact, times or components without posting an update.

The statuses are:

- Incidents: `investigating`, `identified`, `monitoring`, `resolved`.
- Maintenance: `scheduled`, `in_progress`, `completed`.

Maintenance follows its window on its own. At the start it moves to `in_progress` with the update "The scheduled maintenance has started.", and at the end to `completed` with "The scheduled maintenance is complete.". With **Keep it in progress until someone completes it**, it stays `in_progress` past the end until you click **Complete**.

A resolved incident or completed maintenance stays listed, with its updates, for 14 days. The page's incident history covers the last 365 days.

### Automatic incidents from monitors

Under **Settings → Basic settings**, **When a linked monitor goes down** sets what happens when a monitor behind a component goes down:

- **Off** (the default): nothing is posted.
- **Open a draft for me to publish**: a draft incident waits under **Incidents** in the editor.
- **Open and publish an incident**: the incident shows on the page as soon as it opens.

When it is not **Off**, you can also set:

- **Open it**: right away, or after the monitor has been down for a number of minutes, up to 60. A monitor that recovers before then opens nothing.
- **Impact**: Major by default. Major shows the component as Partial outage, but while its monitor is down it shows Major outage either way.
- **Incident title**: `{component} is down` by default. `{component}` becomes the component's name.
- **First update**: `Automated checks for {component} are failing. We are investigating.` by default.

What happens when the monitor recovers depends on whether anyone has posted an update on the incident:

- **Nobody has**: Maple resolves it with "Automated checks are passing again. This incident has been resolved.".
- **Someone has**: Maple moves it to `monitoring` and leaves resolving it to you.

A component's status follows its monitor whether or not this setting is on.

## Appearance

**Settings → Appearance** holds:

- **Branding**: **Logo** (also the image when the page is shared), **Dark mode logo** and **Favicon**. Upload an image or link to one.
- **Preset**: **Default**, **Maple**, **Mono**, **Cosmic Night** or **Vintage Paper**. Picking a preset also resets the font and corners to the ones it is designed around.
- **Mode**: **Auto** follows each visitor's light or dark setting. **Light** or **Dark** forces one, and only then can you set your own **Background**, **Text**, **Card** and **Border** colors. **Accent** colors links and highlights in every mode.
- **Corners**: **Square**, **Small**, **Medium** or **Large**.
- **Font**: **Sans serif**, **Serif** or **Monospace** (system fonts).

Colors are `#rrggbb` hex values. Maple refuses a theme whose text would be hard to read: text on the background and on cards, and the status colors on both, need a WCAG contrast ratio of at least 4.5:1. The editor shows "Text is hard to read" with the ratio it found, and the API answers with the same message. An accent below 4.5:1 on the background is still used as a fill, but links keep the preset's link color.

It also holds **Show powered by Maple** and the links: **Website URL**, **Privacy policy URL**, **Terms of service URL** and **Support URL** (shown as Contact support in the header). Links must be `https`. The page name, **Address** and description are under **Settings → Basic settings**.

## Private pages

**Settings → Basic settings → Who can view** has three options. Changing it needs the engineer or admin role.

| Option                 | Who can read it                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Public**             | Anyone with the address. Feeds, JSON and the badge are open.                                                                           |
| **Password-protected** | Visitors who enter the page password. No subscribe link, feeds need the password, and search engines leave it out.                     |
| **Internal**           | Members of your organization, signed in to Maple. The page's address and custom domain answer not found; members read it inside Maple. |

Pick **Password-protected**, type a **Password** of 8 to 256 characters and save. Visitors enter it once per browser and stay signed in for 30 days. Saving a new password signs every visitor out.

An internal page cannot have a custom domain, so remove the domain before switching to internal. An internal page has no public address, so the editor offers no break-glass token for it either.

## Custom domain

A page can answer on a subdomain you control, such as `status.acme.com`, with a certificate Maple issues and renews. You need the engineer or admin role.

1. Open **Settings → Basic settings**. Under **Custom domain**, enter the **Hostname** and click **Add domain**.
2. Add both records from the **DNS records to add** table at your DNS provider:
    - A `CNAME` from your hostname to the target Maple shows. It points the domain at Maple and is always needed.
    - A `TXT` record named `_maple-challenge.<your hostname>`. It proves you own the domain, and Maple sets the domain up only after it finds this record. You can remove it once the domain is active.
3. Wait for the badge to change from **Waiting for DNS** to **Issuing certificate** and then **Active**. Maple checks every minute for the first hour, then every ten minutes. **Check now** checks at once and retries a failed certificate. While the certificate is being issued, the table may list more `TXT` records: one marked optional, and records for the certificate, which you add only when they are listed.

The `TXT` value is specific to your organization and this page, so the record works for no one else. A `CNAME` that points at Maple is not enough for anyone to serve a page on your domain.

If Maple says a hostname is held by another status page that has not proved it owns the domain, the message gives the `TXT` record to add. Publish the record, then add the domain again, and the domain becomes yours.

Domains that were added before this record was required keep working and need no change.

Once the domain is active, the page, its feeds and its JSON answer on the domain. Feed links, the Slack command and the dashboard's links use it too.

- **Needs attention** means the domain stopped. The panel says what went wrong.
- **Remove** stops serving the page on the domain within a minute. The page stays up at its Maple address.

The rules for a custom domain:

- The hostname must be a subdomain. An apex domain such as `acme.com` cannot point at Maple.
- IP addresses, names under `maple.dev` and reserved names such as `localhost` are refused.
- A page has one custom domain, and a hostname can belong to only one page.
- A domain that is not active within 7 days of being added is removed, so add the DNS records soon after you add the domain.

## Post while Maple is down (break-glass)

The page keeps serving its last published state even when the rest of Maple is unreachable. A break-glass token lets you post incident updates straight to the hosted page when Maple itself is down. Managing the token needs the admin role.

1. Open **Settings → Advanced**. Under **Break-glass token**, click **Issue token**.
2. Copy the token, which starts with `mstat_`, into your password manager. It is not shown again. The panel then shows only its last 6 characters.

During an outage:

1. Open `/_manage` on the page's address, for example `https://status.acme.com/_manage`. On a password-protected page, enter the page password first.
2. Fill in the form:
    - The **Break-glass token**.
    - The **Incident**: an open one or **New incident**.
    - A **Title** for a new incident.
    - A **Status** and **Impact**. Left at **No change**, a new incident starts as Investigating with impact Major.
    - The **Message** and the affected components.
3. Click **Post update**. The page shows the update at once.

When Maple is back, it imports these updates into the page's incidents.

**Replace token** stops the old token at once. **Revoke** refuses every later post until you issue a new one.

## Subscribers and feeds

A public page has a **Subscribe to updates** link in its header. It lists the feed links, the Slack command `/feed subscribe <feed URL>`, which posts each update to a channel, and the address of the planned maintenance calendar. Maple does not send email or SMS to subscribers. Every public page also serves:

| Path                  | What it returns                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `/feed.rss`           | RSS 2.0, one item per incident update, newest first                                                        |
| `/feed.atom`          | Atom, the same items                                                                                       |
| `/calendar.ics`       | Planned maintenance as a calendar to subscribe to. `?incident=` limits it to one                           |
| `/api/v1/status.json` | Overall status, components, open incidents and planned maintenance, in the statuspage.io summary format    |
| `/api/v1/uptime.json` | Daily uptime per component. `?days=` takes 1 to 365 (default 90); `?component=` limits it to one component |
| `/badge.svg`          | A badge with the current status                                                                            |

A password-protected page serves these only to a visitor who entered the password, and an internal page serves none.

## From an AI assistant or the API

On the [MCP server](/docs/reference/mcp):

- `get_status_page` lists every page, or with `page` (slug, name or id) shows one as visitors see it, drafts included. `include_config=true` adds the page's config document.
- `manage_status_page action=post_update` opens an incident on `page` with `title` and `message`, or maintenance when you pass `starts_at` and `ends_at`. With `incident`, it posts the next update and moves it to `status`. `impact` and `components` are optional. New posts are drafts unless `publish=true`.
- `manage_status_page action=create` creates a page from a `name` (and optional `slug` and `description`). It starts as a draft with no components.
- `manage_status_page action=apply_config` replaces a page's settings, theme and components with an edited config document. It refuses the write if the config changed since you read it (`if_version`).
- `manage_status_page action=set_domain` serves a page on your own subdomain (`domain`) and returns the DNS records to add. Call it again with the same domain to check them now; `remove=true` removes it.
- `manage_status_page action=publish` makes a draft page public. It goes live within a minute.

In the [REST API](/docs/reference/api), pages live under `/v2/status_pages` (scopes `status_pages:read` and `status_pages:write`) and incidents under `/v2/status_page_incidents` (scopes `status_page_incidents:read` and `status_page_incidents:write`):

| Endpoint                                                   | What it does                                                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET`, `POST /v2/status_pages`                             | List pages, or create one with its components (`publish: false` creates a draft) |
| `POST /v2/status_pages/preview`                            | Build the page a draft config would publish, without saving                      |
| `GET`, `PATCH`, `DELETE /v2/status_pages/{id}`             | Read, update or delete a page                                                    |
| `GET /v2/status_pages/{id}/view`                           | The page as visitors see it, whatever its visibility                             |
| `POST /v2/status_pages/{id}/publish`                       | Publish now instead of within the minute                                         |
| `GET`, `PUT /v2/status_pages/{id}/config`                  | The whole page as one document; `PUT` replaces it, with optional `?if_version=`  |
| `/v2/status_pages/{id}/components`                         | `GET` and `POST`, `PATCH` and `DELETE` on `/{component_id}`, `POST .../reorder`  |
| `PUT`, `DELETE /v2/status_pages/{id}/password`             | Set or remove the page password                                                  |
| `POST /v2/status_pages/{id}/rotate_break_glass`            | Issue a break-glass token; `DELETE .../break_glass` revokes it                   |
| `GET`, `PUT`, `DELETE /v2/status_pages/{id}/custom_domain` | Read, set or remove the custom domain; `POST .../check` checks it now            |
| `GET`, `POST /v2/status_page_incidents`                    | List incidents and maintenance, or open one with its first update                |
| `GET`, `PATCH`, `DELETE /v2/status_page_incidents/{id}`    | Read, edit or delete one                                                         |
| `POST /v2/status_page_incidents/{id}/updates`              | Post an update; `resolved` or `completed` closes it                              |

Writes to a page, its password and its `visibility` need the engineer or admin role; the break-glass endpoints need an admin. The custom domain is not part of the config document. To declare a page in code, use [`Maple.StatusPage`](/docs/iac/alchemy-resources#maplestatuspage) in Alchemy or [`maple_status_page`](/docs/iac/terraform-resources#maple_status_page) in Terraform; there is no Pulumi resource.

## Limits

- **Address** (slug): 3 to 48 lowercase letters, digits or inner hyphens, unique within your organization.
- Components: at most 200 per page.
- An incident update message: up to 20,000 characters. A break-glass message: up to 5,000 characters, with a title of up to 200.
- Page links: up to 2,048 characters, `https` only.
- Page password: 8 to 256 characters.
- Uptime bars: 90 days on the page, 365 days through `/api/v1/uptime.json`.
- Resolved incidents stay listed for 14 days. The page says live checks are delayed after 5 minutes without fresh data.
- Break-glass: at most 50 updates wait at the page until Maple imports them.

## Next steps

- [Uptime checks](/docs/alerting/uptime-checks): the monitors that drive components.
- [Heartbeat monitors](/docs/alerting/heartbeat-monitors): monitors for cron jobs and scheduled workers.
- [Incidents](/docs/alerting/incidents): the internal incidents a down monitor opens.
