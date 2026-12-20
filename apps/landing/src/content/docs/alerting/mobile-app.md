---
title: "Maple Companion iOS on-call app"
description: "Install Maple Companion on iPhone (iOS 18+) to receive on-call pages, acknowledge from the Lock Screen or widgets, and view shift schedules."
group: "Alerting"
order: 4.8
navLabel: "Mobile app"
---

**Maple Companion** is Maple's iOS-only iPhone app (requires iOS 18 or later). It puts on-call on your phone: pages arrive as push notifications you can acknowledge without unlocking, the on-call schedule shows who has each rotation, and widgets keep what is paging you on the Home and Lock Screen. It also shows open incidents, service health, and error issues. You can read dashboards on your phone. Use the web app to build or edit dashboards, write queries and change organization settings.

## Install and sign in

1. Install [Maple Companion from the App Store](https://apps.apple.com/app/id6762027292) on an iPhone with iOS 18 or later.
2. Open it and sign in with the same account you use for the Maple dashboard.
3. If you belong to more than one organization, pick one. Switch later with **Switch organization**.
4. Allow notifications when the app asks. Without them, pages cannot reach the phone.

Organizations in the US and [EU regions](/docs/reference/regions) both work; the app talks to your organization's region.

## Get paged on your phone

A phone gets a page when an [escalation chain](/docs/alerting/escalation-chains) step pages you, either as a **Person** target or through an [on-call schedule](/docs/alerting/on-call-schedules) you are on call for. Pages go to every phone you are signed in on, as Time Sensitive notifications, and are not filtered by the app's notification preferences.

The notification names the rule, what it measured and the group that breached. To answer it:

- **From the banner:** long-press it and tap **Acknowledge**. This works without unlocking the phone.
- **From the Lock Screen:** the incident's Live Activity, and the Dynamic Island when expanded, carry **Acknowledge** while nobody has the incident, with who is paged next and a countdown to it.
- **From the app:** open the incident and tap **Acknowledge** in the bar at the bottom. Its menu also holds **Resolve** and **Unacknowledge**.

Acknowledging pauses the escalation chain, as it does on the web. Acknowledging and resolving need the permission to respond to incidents.

The incident screen says who has the incident, who the next step pages and when, and lists pages, acknowledgments and on-call gaps in its timeline. On the **Triage** tab, incidents that paged you lead in their own section.

## Incident notifications

Apart from pages, the app can notify every signed-in phone in the organization about incidents, whatever destinations the rule has. Choose which ones under **Account → Notifications**:

| Setting            | What it sends                                                       |
| ------------------ | ------------------------------------------------------------------- |
| Critical incidents | Breaks through Focus; reminders space out the longer one stays open |
| Warnings           | One notification each; warnings never repeat                        |
| Resolved           | Quiet, with no sound                                                |

Preferences apply to the current organization on this phone. The same screen shows whether notifications are on and whether Live Activities are allowed on the Lock Screen.

## The on-call schedule

When your organization has [on-call schedules](/docs/alerting/on-call-schedules), the **Overview** tab shows a shift card under its headline: **On call now** with the schedule, until when and who takes over, **Next shift** with when and on which schedule, or **Off call**. Tap it to open **On call**:

- **Your shifts** over the next 60 days.
- **On call now**: who has each schedule at this moment.
- **Coverage gaps**: stretches when nobody is on call.

Open a schedule for a read-only view of **Who covers** the next 14 days, the **Upcoming** handoffs and its coverage gaps. Schedules and overrides are edited on the web.

## Widgets

Add these from the Home Screen or Lock Screen widget gallery:

| Widget   | Sizes                      | What it shows                                                                                   |
| -------- | -------------------------- | ----------------------------------------------------------------------------------------------- |
| Pages    | Small, medium, Lock Screen | What is paging you right now, with who is paged next and a countdown, and **Acknowledge** on it |
| On call  | Small, medium, Lock Screen | Whether you are on call, until when, and who is on call now                                     |
| Schedule | Medium                     | One schedule you pick: who has it now and over the next seven days                              |

The app also has **Ongoing issues** and **Throughput** widgets. **Acknowledge** on the Pages widget works only for incidents that paged you, and only shows when you can respond to incidents.

## Send a test page

Before your first shift, check that a page reaches the phone:

1. Open **Account → Notifications**, or the **On call** screen.
2. Tap **Send a test page**.

The test goes to every phone you are signed in on, through the same delivery as a real page, and the app says what came of it.

While you are on call, or have a shift starting within 7 days, the app shows a warning when a page would not reach this phone: notifications off, banners or sound off, Time Sensitive notifications off, or the phone not registered. The warning has one button that fixes the problem, such as **Open settings**. Nothing shows when the phone is fine.

## Troubleshooting

- **No page arrived.** Send a test page and follow the warning it shows. Check that iOS allows Time Sensitive notifications for Maple Companion, or a Focus mode can hold pages back.
- **No Acknowledge on the banner or widget.** Your role cannot respond to incidents, or the incident is already acknowledged or resolved.
- **Nothing on the Lock Screen.** Live Activities are off for the app in iOS Settings. **Account → Notifications** shows their state.

## Next steps

- [Escalation chains](/docs/alerting/escalation-chains): page people step by step.
- [On-call schedules](/docs/alerting/on-call-schedules): set up who is on call.
- [Incidents](/docs/alerting/incidents): acknowledging, resolving and the timeline.
