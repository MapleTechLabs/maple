------------------------------ MODULE AlertFlowRun ------------------------------
(* One v2 (effect/workflow + PgWorkflowEngine) alert_flow_runs row walking:
     gate (external world state may flip between ticks) -> notify -> incident_open
   under concurrent ticks, lease expiry, and external cancellation (interrupt).

   Mirrors packages/backend/src/services/alerts/pg-workflow-engine.ts,
   alert-flow-workflow.ts, and AlertFlowsService.ts:
     Claim                 CAS on attempt while active and unclaimed or lease expired
     WorldFlip             external deploy/silence state flips from pass -> suppress
     GateEval              evaluates gate; when Journal = TRUE commits result fenced on
                           attempt into alert_flow_activities so replays reuse it
     ActFenced             one transaction: lock run WHERE attempt = held[t], check
                           alert_flow_activities(notify), insert incident + deliveries +
                           alert_flow_runs.incident_id + journal atomically
     ActRead/Write         unfenced variant (Fence = FALSE) where read and write split
     ExternalInterruptWake single-run interrupt writes Workflow/InterruptSignal without
                           bumping attempt (wake-only signal)
     ExternalInterruptBulk bulk/user cancel writes Workflow/InterruptSignal, bumps attempt,
                           and clears claimedAt so stale holders cannot commit
     WakeCleanupTick       wakes a fresh tick when an active run is interrupted so cleanup
                           is reachable even after earlier ticks finished
     CleanupResolve        production cleanup step 1: resolves any open incident
                           (flowResolveRun) BEFORE the fenced terminal status commit
     CleanupCancel         production cleanup step 2: fenced on attempt, commits
                           status = "cancelled" and releases claimedAt
     Finish                fenced completion/suspension releases claimedAt

   Scope of modeled guarantees:
     - NoDoubleSend bounds modeled delivery enqueues (not external provider sends).
     - NoDivergentReplay checks that once a delivery is enqueued, replay never marks the
       run suppressed.
     - NoOrphanedIncident is a safety check that any run reaching status = "cancelled"
       has no open incident.
   A tick may stall between claim and commit past LeaseTicks, letting another tick
   claim the run while the first tick is still in flight. *)
EXTENDS Naturals

CONSTANTS Ticks,      \* tick invocations that may run the same lane
          LeaseTicks, \* PG_WORKFLOW_LEASE_MS
          MaxTime,    \* bound on the clock for the checker
          Fence,      \* TRUE = transactional writes lock run WHERE attempt = held[t]
          Journal     \* TRUE = gate result is memoized in alert_flow_activities

VARIABLES now,
          attempt,
          claimedAt,
          status,         \* "running" | "incident_open" | "suppressed" | "cancelled"
          worldGatePass,  \* external gate state (can flip from TRUE to FALSE)
          gateJournal,    \* "none" | "pass" | "suppressed"
          notifyJournal,  \* FALSE | TRUE
          incidentOpen,   \* FALSE | TRUE
          deliveries,     \* Nat
          interrupted,    \* FALSE | TRUE (Workflow/InterruptSignal persisted)
          pc,             \* per tick: "idle" | "gate" | "act" | "read" | "write" | "cleanup_resolve" | "cleanup_cancel" | "finish" | "done"
          held,           \* attempt held by tick
          seen            \* unfenced read cache

vars == <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
          notifyJournal, incidentOpen, deliveries, interrupted, pc, held, seen>>

None == 0

Init ==
  /\ now = 1
  /\ attempt = 0
  /\ claimedAt = None
  /\ status = "running"
  /\ worldGatePass = TRUE
  /\ gateJournal = "none"
  /\ notifyJournal = FALSE
  /\ incidentOpen = FALSE
  /\ deliveries = 0
  /\ interrupted = FALSE
  /\ pc = [t \in Ticks |-> "idle"]
  /\ held = [t \in Ticks |-> 0]
  /\ seen = [t \in Ticks |-> 0]

Active == status \in {"running", "incident_open"}

Claimable ==
  /\ Active
  /\ (claimedAt = None \/ claimedAt + LeaseTicks <= now)
  /\ (status = "running" \/ interrupted)

Claim(t) ==
  /\ pc[t] = "idle"
  /\ Claimable
  /\ attempt' = attempt + 1
  /\ claimedAt' = now
  /\ held' = [held EXCEPT ![t] = attempt + 1]
  /\ pc' = [pc EXCEPT ![t] = IF interrupted THEN "cleanup_resolve" ELSE "gate"]
  /\ UNCHANGED <<now, status, worldGatePass, gateJournal, notifyJournal,
                 incidentOpen, deliveries, interrupted, seen>>

\* External world changes: a deploy lands after the flow started.
WorldFlip ==
  /\ worldGatePass = TRUE
  /\ worldGatePass' = FALSE
  /\ UNCHANGED <<now, attempt, claimedAt, status, gateJournal, notifyJournal,
                 incidentOpen, deliveries, interrupted, pc, held, seen>>

\* Wake-only interrupt signal (e.g. interruptFlowRun without attempt bump).
ExternalInterruptWake ==
  /\ ~interrupted
  /\ Active
  /\ interrupted' = TRUE
  /\ UNCHANGED <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
                 notifyJournal, incidentOpen, deliveries, pc, held, seen>>

\* Bulk interrupt / user cancel (interruptFlowRunsForFlow / cancelRun step 1):
\* writes InterruptSignal, increments attempt, and clears claimedAt so any stale
\* holder is fenced out of GateStep, ActFenced, Finish, and CleanupCancel.
ExternalInterruptBulk ==
  /\ ~interrupted
  /\ Active
  /\ interrupted' = TRUE
  /\ attempt' = attempt + 1
  /\ claimedAt' = None
  /\ UNCHANGED <<now, status, worldGatePass, gateJournal,
                 notifyJournal, incidentOpen, deliveries, pc, held, seen>>

\* Scheduler wake: when an active run is interrupted and no tick is idle or already
\* cleaning up, a new cron tick arrives to claim and run cleanup.
WakeCleanupTick(t) ==
  /\ pc[t] = "done"
  /\ interrupted
  /\ Active
  /\ (claimedAt = None \/ claimedAt + LeaseTicks <= now)
  /\ ~\E u \in Ticks : pc[u] \in {"idle", "cleanup_resolve", "cleanup_cancel"}
  /\ pc' = [pc EXCEPT ![t] = "idle"]
  /\ held' = [held EXCEPT ![t] = 0]
  /\ seen' = [seen EXCEPT ![t] = 0]
  /\ UNCHANGED <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
                 notifyJournal, incidentOpen, deliveries, interrupted>>

\* Step 1: evaluate or replay gate.
GateStep(t) ==
  /\ pc[t] = "gate"
  /\ IF interrupted
       THEN /\ pc' = [pc EXCEPT ![t] = "cleanup_resolve"]
            /\ UNCHANGED <<status, gateJournal, claimedAt>>
       ELSE IF Journal /\ gateJournal = "pass"
         THEN /\ pc' = [pc EXCEPT ![t] = IF Fence THEN "act" ELSE "read"]
              /\ UNCHANGED <<status, gateJournal, claimedAt>>
         ELSE IF Journal /\ gateJournal = "suppressed"
           THEN /\ pc' = [pc EXCEPT ![t] = "finish"]
                /\ UNCHANGED <<status, gateJournal, claimedAt>>
           ELSE \* Evaluate live world state; journal it fenced on attempt if Journal = TRUE
                IF Fence /\ attempt # held[t]
                  THEN \* Lease lost or fenced by bulk interrupt: abandon without writing
                       /\ pc' = [pc EXCEPT ![t] = "done"]
                       /\ UNCHANGED <<status, gateJournal, claimedAt>>
                  ELSE IF worldGatePass
                    THEN /\ gateJournal' = IF Journal THEN "pass" ELSE gateJournal
                         /\ pc' = [pc EXCEPT ![t] = IF Fence THEN "act" ELSE "read"]
                         /\ UNCHANGED <<status, claimedAt>>
                    ELSE /\ gateJournal' = IF Journal THEN "suppressed" ELSE gateJournal
                         /\ status' = "suppressed"
                         /\ claimedAt' = None
                         /\ pc' = [pc EXCEPT ![t] = "done"]
  /\ UNCHANGED <<now, attempt, worldGatePass, notifyJournal, incidentOpen,
                 deliveries, interrupted, held, seen>>

\* Step 2 (fenced): lock run WHERE attempt = held[t], check notify journal,
\* open incident + queue delivery + write journal in one atomic transaction.
ActFenced(t) ==
  /\ Fence
  /\ pc[t] = "act"
  /\ IF attempt = held[t]
       THEN IF notifyJournal
              THEN /\ pc' = [pc EXCEPT ![t] = "finish"]
                   /\ UNCHANGED <<notifyJournal, incidentOpen, deliveries>>
              ELSE /\ notifyJournal' = TRUE
                   /\ incidentOpen' = TRUE
                   /\ deliveries' = deliveries + 1
                   /\ pc' = [pc EXCEPT ![t] = "finish"]
       ELSE \* Lease lost or fenced by bulk interrupt: abandon cleanly
            /\ pc' = [pc EXCEPT ![t] = "done"]
            /\ UNCHANGED <<notifyJournal, incidentOpen, deliveries>>
  /\ UNCHANGED <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
                 interrupted, held, seen>>

\* Step 2 (unfenced): read and insert are separate steps.
ActRead(t) ==
  /\ ~Fence
  /\ pc[t] = "read"
  /\ seen' = [seen EXCEPT ![t] = deliveries]
  /\ pc' = [pc EXCEPT ![t] = "write"]
  /\ UNCHANGED <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
                 notifyJournal, incidentOpen, deliveries, interrupted, held>>

ActWrite(t) ==
  /\ ~Fence
  /\ pc[t] = "write"
  /\ deliveries' = IF seen[t] = 0 THEN deliveries + 1 ELSE deliveries
  /\ incidentOpen' = TRUE
  /\ notifyJournal' = TRUE
  /\ pc' = [pc EXCEPT ![t] = "finish"]
  /\ UNCHANGED <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
                 interrupted, held, seen>>

\* Production cleanup step 1: resolve any open incident for the run (idempotent)
\* before the fenced journal/status commit.
CleanupResolve(t) ==
  /\ pc[t] = "cleanup_resolve"
  /\ incidentOpen' = FALSE
  /\ pc' = [pc EXCEPT ![t] = "cleanup_cancel"]
  /\ UNCHANGED <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
                 notifyJournal, deliveries, interrupted, held, seen>>

\* Production cleanup step 2: fenced on attempt, commit status = "cancelled" and
\* release claimedAt. A stale holder abandons without committing terminal status.
CleanupCancel(t) ==
  /\ pc[t] = "cleanup_cancel"
  /\ IF ~Fence \/ attempt = held[t]
       THEN /\ status' = "cancelled"
            /\ claimedAt' = None
       ELSE UNCHANGED <<status, claimedAt>>
  /\ pc' = [pc EXCEPT ![t] = "done"]
  /\ UNCHANGED <<now, attempt, worldGatePass, gateJournal, notifyJournal,
                 incidentOpen, deliveries, interrupted, held, seen>>

\* Suspend/finish after notify: transition to incident_open (or cleanup if interrupted).
Finish(t) ==
  /\ pc[t] = "finish"
  /\ IF interrupted
       THEN /\ IF ~Fence \/ attempt = held[t]
                 THEN /\ pc' = [pc EXCEPT ![t] = "cleanup_resolve"]
                      /\ UNCHANGED <<status, claimedAt>>
                 ELSE /\ pc' = [pc EXCEPT ![t] = "done"]
                      /\ UNCHANGED <<status, claimedAt>>
       ELSE /\ IF attempt = held[t]
                 THEN /\ status' = IF notifyJournal THEN "incident_open" ELSE status
                      /\ claimedAt' = None
                 ELSE UNCHANGED <<status, claimedAt>>
            /\ pc' = [pc EXCEPT ![t] = "done"]
  /\ UNCHANGED <<now, attempt, worldGatePass, gateJournal, notifyJournal,
                 incidentOpen, deliveries, interrupted, held, seen>>

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<attempt, claimedAt, status, worldGatePass, gateJournal,
                 notifyJournal, incidentOpen, deliveries, interrupted, pc, held, seen>>

Next ==
  \/ Tick
  \/ WorldFlip
  \/ ExternalInterruptWake
  \/ ExternalInterruptBulk
  \/ \E t \in Ticks :
       \/ Claim(t)
       \/ WakeCleanupTick(t)
       \/ GateStep(t)
       \/ ActFenced(t)
       \/ ActRead(t)
       \/ ActWrite(t)
       \/ CleanupResolve(t)
       \/ CleanupCancel(t)
       \/ Finish(t)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ now \in 1..MaxTime
  /\ deliveries \in Nat
  /\ status \in {"running", "incident_open", "suppressed", "cancelled"}
  /\ gateJournal \in {"none", "pass", "suppressed"}
  /\ pc \in [Ticks -> {"idle", "gate", "act", "read", "write",
                       "cleanup_resolve", "cleanup_cancel", "finish", "done"}]

\* Safety: modeled delivery enqueues per run never exceed 1 (does not model external provider retries).
NoDoubleSend == deliveries <= 1

\* Safety: once notify has enqueued a delivery, replay never marks the run suppressed.
NoDivergentReplay == ~(deliveries > 0 /\ status = "suppressed")

\* Safety: if a run reaches cancelled, its modeled incident is not open.
NoOrphanedIncident == (status = "cancelled") => ~incidentOpen

\* Vacuity: deliveries are reachable.
NeverSent == deliveries = 0

\* Vacuity: an interrupted run that opened an incident can reach cleanup and cancel cleanly.
NeverCleanedUp == ~(deliveries > 0 /\ status = "cancelled" /\ ~incidentOpen)
=============================================================================
