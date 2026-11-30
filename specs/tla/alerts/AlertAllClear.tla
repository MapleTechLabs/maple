----------------------------- MODULE AlertAllClear -----------------------------
(* One incident, one destination, one trigger page (e.g. an escalation step) in
   flight while the evaluator resolves the incident.
   Mirrors packages/backend/src/services/alerts/AlertsService.ts:
     evaluator   tick prefetch (AS:6157) -> resolve UPDATE (AS:4751) ->
                 all-clear rows queued after commit, outside the txn (AS:4801-4821),
                 skipped when the prefetched incident "told nobody"
                 (lastDeliveredEventType = null, CORE:376)
     worker      stalePages check (AS:2920) -> send -> resolveLatePage (AS:2774,
                 incident FOR UPDATE, covering = a queued/sent resolve) ->
                 finalize -> recordIncidentDelivery stamps lastDeliveredEventType
   StartStamp = "null": the incident is flap-suppressed (told nobody so far).
   StartStamp = "trigger": the incident already paged someone.
   Decide picks when and from what the resolve decides "told nobody":
     "prefetch"  today: the tick-head snapshot of the incident's stamp
     "queue"     shipped fix: after the resolve commits, from the delivery rows
                 (a trigger processing or sent counts as told) and the stamp
     "txn"       ideal: the same check, with the all-clear queued in the resolve
                 transaction under the incident lock *)
EXTENDS Naturals

CONSTANTS Decide, StartStamp

VARIABLES inc, stamp, snapToldNobody, evPc, wPc, pageRow, landed, allClears

vars == <<inc, stamp, snapToldNobody, evPc, wPc, pageRow, landed, allClears>>

Init ==
  /\ inc = "open"
  /\ stamp = StartStamp
  /\ snapToldNobody = TRUE
  /\ evPc = "prefetch"
  /\ wPc = "check"
  /\ pageRow = "queued"
  /\ landed = FALSE
  /\ allClears = 0

ToldNobodyNow ==
  IF Decide = "prefetch" THEN stamp = "null"
  ELSE pageRow \notin {"processing", "success"} /\ stamp = "null"

\* ---------------- evaluator ----------------
Prefetch ==
  /\ evPc = "prefetch"
  /\ snapToldNobody' = ToldNobodyNow
  /\ evPc' = "resolve"
  /\ UNCHANGED <<inc, stamp, wPc, pageRow, landed, allClears>>

Resolve ==
  /\ evPc = "resolve"
  /\ inc' = "resolved"
  /\ IF Decide = "txn"
       THEN /\ allClears' = IF ToldNobodyNow THEN allClears ELSE allClears + 1
            /\ evPc' = "done"
       ELSE /\ UNCHANGED allClears
            /\ evPc' = "queue"
  /\ UNCHANGED <<stamp, snapToldNobody, wPc, pageRow, landed>>

QueueAllClear ==
  /\ evPc = "queue"
  /\ allClears' = IF (IF Decide = "queue" THEN ToldNobodyNow ELSE snapToldNobody)
                   THEN allClears ELSE allClears + 1
  /\ evPc' = "done"
  /\ UNCHANGED <<inc, stamp, snapToldNobody, wPc, pageRow, landed>>

\* ---------------- worker ----------------
Check ==
  /\ wPc = "check"
  /\ pageRow' = "processing"
  /\ wPc' = IF inc = "open" THEN "send" ELSE "done"   \* stale page: dropped
  /\ UNCHANGED <<inc, stamp, snapToldNobody, evPc, landed, allClears>>

Send ==
  /\ wPc = "send"
  /\ landed' = TRUE
  /\ wPc' = "late"
  /\ UNCHANGED <<inc, stamp, snapToldNobody, evPc, pageRow, allClears>>

\* resolveLatePage: only acts once the incident is no longer open.
LatePage ==
  /\ wPc = "late"
  /\ allClears' = IF inc /= "open" /\ allClears = 0 THEN allClears + 1 ELSE allClears
  /\ wPc' = "record"
  /\ UNCHANGED <<inc, stamp, snapToldNobody, evPc, pageRow, landed>>

Record ==
  /\ wPc = "record"
  /\ pageRow' = "success"
  /\ stamp' = "trigger"
  /\ wPc' = "done"
  /\ UNCHANGED <<inc, snapToldNobody, evPc, landed, allClears>>

Done == evPc = "done" /\ wPc = "done"

Next ==
  \/ Prefetch \/ Resolve \/ QueueAllClear
  \/ Check \/ Send \/ LatePage \/ Record
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

\* A page that reached the provider gets an all-clear once everyone is done.
NoStrandedPage == (Done /\ landed) => allClears >= 1

\* One page, one all-clear: a second one is a duplicate message in chat or email.
OneAllClear == allClears <= 1

\* Vacuity guard: the page must be able to land.
PageCanLand == ~landed
=============================================================================
