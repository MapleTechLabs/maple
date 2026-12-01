---
title: "Roles and permissions"
description: "What each built-in role in Maple can do, how to create custom roles from the permission catalog, how to assign a role to a member, and what happens to a member's keys and devices when their role changes."
group: "Reference"
order: 12
---

A role is a named set of permissions, and a permission allows one kind of action, such as managing alerts or reading the audit log. Each member of an organization holds exactly one role.

This page covers the four built-in roles, how to make your own custom roles, how to limit a role to some namespaces, how to give a role to a member, and what happens to a member's credentials when their role changes. Restricted [API keys](/docs/reference/authentication#api-keys) are limited by the role of the member who creates them, so this page also tells you what a key can be given.

## Built-in roles

Every organization starts with these four roles:

| Role     | Who it's for                                                 | What it can do                                                                                                                                                                     |
| -------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Analyst  | People who look at data but don't respond to incidents       | Read telemetry, run raw SQL, build and share dashboards, ask Maple AI, connect the CLI, mobile app and MCP clients                                                                 |
| Member   | Most of the team. New invitations default to this role       | Everything Analyst can do, plus triage errors, respond to incidents, run investigations, post status page updates and approve Maple AI actions                                     |
| Engineer | People who set up and maintain how your telemetry is handled | Everything Member can do, plus manage integrations, data sources, alerts, on-call, SLOs, uptime monitors, status pages, sources, ingest rules, ingest keys and restricted API keys |
| Admin    | Owners of the organization                                   | Everything, including billing, members, roles, single sign-on, full-access API keys and the audit log                                                                              |

Built-in roles can't be edited. To change one, duplicate it and edit the copy (see [Custom roles](#custom-roles)).

An organization always needs at least one Admin, and nobody can change their own role.

## Permissions

The role editor lists permissions in groups. This table shows what each group contains:

| Group                  | Permissions                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read access            | Read telemetry, run raw SQL, build dashboards, share dashboards publicly, ask Maple AI, connect devices and clients                                                               |
| Everyday work          | Approve Maple AI actions, edit the shared service map, create MCP keys, join the support channel                                                                                  |
| Incident response      | Triage error issues, respond to incidents, run investigations, post status page updates, triage recommendations                                                                   |
| Alerting and detection | Manage alerts, on-call schedules, SLOs and budgets, uptime monitors and error notifications; configure anomaly detection and AI triage                                            |
| Status pages           | Edit status pages, control who can view them, manage break-glass tokens                                                                                                           |
| Ingestion and data     | View public ingest key, view and roll ingest keys, manage sources, ingest rules, attribute mappings and scrape targets, connect and query data sources, manage the data warehouse |
| Integrations and code  | Manage integrations, configure code review, turn on automatic PR approval, open the Security Center, upload source maps, run code security audits                                 |
| Keys and AI providers  | Create restricted API keys, manage all API keys, manage model provider keys, see every MCP connection                                                                             |
| Organization           | Manage the organization, members, roles, billing and single sign-on; read the audit log; triage agent feedback                                                                    |

Some of these, such as **Turn on automatic PR approval**, can't go in a custom role; see [Permissions only Admin can have](#permissions-only-admin-can-have). A custom role's editor lists only the permissions it can be given.

One more permission, **Read telemetry in chosen namespaces**, is never ticked by hand. A role gets it in place of **Read telemetry** when you limit it to namespaces; see [Limit a role to namespaces](#limit-a-role-to-namespaces).

The editor marks some permissions **Sensitive**: they cover billing, keys and other credentials, public sharing and organization-wide settings. Give them only to roles that need them.

### Read telemetry comes with most permissions

Most of Maple works on telemetry: alerts route it, investigations read it, integrations send it. So almost every permission includes **Read telemetry**. When you tick one of them, Read telemetry ticks itself and shows which permission requires it.

These permissions don't include Read telemetry:

- Connect devices and clients
- Create MCP keys
- Create restricted API keys
- Join the support channel
- Post status page updates
- View public ingest key
- Manage billing

A role that holds only these can't see traces, logs, metrics or errors. That fits a role for billing or for posting status updates, and nothing else.

One other permission works the same way: **Roll ingest keys** includes **View ingest keys**.

## Custom roles

Make a custom role when none of the built-in roles fits: for example, an Analyst who also needs to manage alerts, or someone who only handles billing. An organization can have up to 20 custom roles.

### Create a role

1. Go to **Settings → Roles** and click **Create role**.
2. Enter a name (up to 40 characters, unique in your organization) and an optional description (up to 160 characters). The description is shown in the role picker on the Members page.
3. Under **Start from**, pick a role to copy its permissions from (any built-in or custom role), or **No role** to start with none.
4. Click **Create and choose permissions**, then tick the permissions you want and click **Save role**.

Nobody holds a new role until you assign it on the Members page.

**Duplicate** in a role's row menu, or **Duplicate to customize** on a built-in role's page, opens the same dialog with that role picked.

### Edit a role

Open the role from **Settings → Roles**. While you edit:

- Use **Compare with** to show another role's permissions next to each row, so you can see what you're adding or removing.
- Filter the list by text, or show only **Granted** or **Sensitive** permissions.
- Saving applies the change to everyone who holds the role on their next request. It can take up to five minutes to reach every session.

### Delete a role

Choose **Delete** from the role's row menu. If members hold it, pick the role they move to. You can pick any role except Admin. To make someone an Admin, change their role on the Members page instead.

### Permissions only Admin can have

These permissions can't be given to a custom role. Only members with the Admin role have them:

| Permission                | Why it stays with Admin                                    |
| ------------------------- | ---------------------------------------------------------- |
| Manage members            | Inviting people and changing roles can make anyone Admin   |
| Manage roles              | A role that edits roles could give itself every permission |
| Manage the organization   | Rename, move or delete the organization                    |
| Manage all API keys       | A full-access API key can do everything an Admin can       |
| Manage single sign-on     | SCIM group mappings can assign the Admin role              |
| Manage the data warehouse | It decides where all your telemetry is stored and read     |
| Turn on automatic PR approval | Maple's approval counts toward a branch's required reviews |
| Triage agent feedback     | Reads feedback from every organization. It only does anything in Maple's own organization |

Duplicating the Admin role gives you every other permission. Some permissions that no built-in role below Admin holds can go in a custom role, such as **Manage billing**, **Manage retention**, **Read the audit log** and **Manage model provider keys**.

## Limit a role to namespaces

A custom role can be limited to some `service.namespace` values, so its members read telemetry only from those namespaces. Use it when a team should see its own services and not the rest of the organization's. Built-in roles always read every namespace.

1. Open the custom role from **Settings → Roles**.
2. Turn on **Limit to namespaces**.
3. Under **Namespaces**, choose from the namespaces reported in the last 7 days, or type a namespace's exact name.
4. Click **Save role**.

A role can name up to 20 namespaces, each up to 64 characters of letters, digits, spaces and `. _ : / @ + -`. A namespace matches the `service.namespace` resource attribute exactly. Telemetry sent without `service.namespace` is in no namespace, so a limited role never reads it. See [OpenTelemetry conventions](/docs/concepts/otel-conventions) for setting the attribute.

### What changes in the permissions

A limited role holds **Read telemetry in chosen namespaces** in place of **Read telemetry**. Every permission that needs Read telemetry is marked **Needs every namespace** in the editor and can't be ticked, and neither can **Manage billing**, which reads the whole organization's usage. What's left are the permissions listed under [Read telemetry comes with most permissions](#read-telemetry-comes-with-most-permissions), apart from billing.

### What a limited role can see

Members on a limited role can open:

- **Traces**: the trace list and trace detail.
- **Logs**.
- **Services**: the service list and the **Overview** tab of a service.

Everything else that shows telemetry stays closed to them, because it reads data that isn't tagged by namespace or that covers every namespace: errors, the **Metrics** page, the other tabs of a service, alerts and incidents, investigations, dashboards, the service map, session replays, product analytics, raw SQL, the telemetry endpoints of the REST API, the MCP server and Maple AI. If your organization stores telemetry in its own ClickHouse warehouse, a limited role can read none of it.

A few things to know:

- The trace list starts from each trace's root span. A trace that starts in another namespace isn't listed, even when some of its spans are in the role's namespaces.
- A trace opened by its ID shows only the spans from the role's namespaces. Spans from other namespaces are left out, not redacted in place, so a member can still learn that a trace ID exists and when it happened.
- Members still open **Settings** and see what every member sees there, including the member list, the role list (with each role's namespaces) and the organization's billing usage totals.
- The Slack and Hazel chat bots don't know who is asking. With answering questions turned on, they answer anyone in the channel from every namespace, a limited member included.

## Assign a role to a member

Only Admins can create, edit and delete roles, and change members' roles. Everyone else can open **Settings → Roles** to see what each role allows.

To change a member's role, go to **Settings → Members** and pick a role from the menu on their row. The menu lists the built-in roles first, then your custom roles. Making someone an Admin asks you to confirm.

When you invite someone, you choose one of the built-in roles. Give them a custom role after they join.

If your identity provider manages roles through [SCIM group mappings](/docs/reference/single-sign-on#map-groups-to-roles), groups map to the built-in roles only. A role set by a mapping can't be changed by hand in Maple.

## When a member's role changes

CLI logins, MCP keys and clients, and mobile app sign-ins keep the permissions their owner had when they were created. When a member's role changes to one with fewer permissions, Maple updates what they created:

| What the member created                      | What happens                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| CLI logins, MCP keys and MCP client sign-ins | Revoked if they carry a permission the new role doesn't have                                            |
| Mobile app and device sign-ins               | Revoked if they carry a permission the new role doesn't have                                            |
| Restricted API keys                          | Narrowed to the new role if the member could still create a key with the same scopes, otherwise revoked |
| Public dashboard share links                 | Revoked if the new role can't share dashboards publicly                                                 |
| Email digests and mobile push notifications  | Turned off if the new role can't read telemetry                                                         |
| Alert destinations                           | Keep working                                                                                            |
| Full-access API keys                         | Keep working                                                                                            |

A role change leaves full-access API keys alone, so automation an Admin set up for the organization keeps running. If someone who made a full-access key should no longer have that access, revoke the key under **Settings → Keys**.

A change to a role with more permissions revokes nothing. Editing a custom role works the same way for everyone who holds it.

Removing someone from the organization revokes every key and credential they created, full-access API keys included. See [Authentication](/docs/reference/authentication) for the kinds of credential Maple issues.

## Next steps

- [Authentication](/docs/reference/authentication): API keys, MCP keys and how they are scoped
- [Single sign-on and SCIM provisioning](/docs/reference/single-sign-on): map identity provider groups to roles
