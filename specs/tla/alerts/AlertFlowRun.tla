------------------------------ MODULE AlertFlowRun ------------------------------
(* One v2 (effect/workflow + PgWorkflowEngine) alert_flow_runs row walking:
     gate (external world state may flip between ticks) -> notify -> incident_open
   under concurrent ticks, lease expiry, and external cancellation (interrupt).

   Mirrors packages/backend/src/services/alerts/pg-workflow-engine.ts and
   alert-flow-workflow.ts:
     Claim          CAS on attempt while active and unclaimed or lease expired
     WorldFlip      external deploy/silence state flips from pass -> suppress
     GateEval       evaluates gate; when Journal = TRUE commits result fenced on
                    attempt into alert_flow_activities so replays reuse it
     ActFenced      one transaction: lock run WHERE attempt = held[t], check
                    alert_flow_activities(notify), insert incident + deliveries +
                    alert_flow_runs.incident_id + journal atomically
     ActRead/Write  unfenced variant (Fence = FALSE) where read and write split
     Interrupt      external cancel/disable writes Workflow/InterruptSignal and wakes
     Cleanup        Workflow.addFinalizer resolves any open incident for the run
                    fenced on attempt and marks run cancelled
     Finish         fenced completion/suspension releases claimedAt

   A tick may stall between claim and commit past LeaseTicks, letting another tick
   claim the run while the first tick is still in flight. *)
EXTENDS Naturals

CONSTANTS Ticks,      \* tick invocations that may run the same lane
          LeaseTicks, \* FLOW_RUN_LEASE_MS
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
          pc,             \* per tick: "idle" | "gate" | "act" | "read" | "write" | "cleanup" | "finish" | "done"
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
  /\ pc' = [pc EXCEPT ![t] = IF interrupted THEN "cleanup" ELSE "gate"]
  /\ UNCHANGED <<now, status, worldGatePass, gateJournal, notifyJournal,
                 incidentOpen, deliveries, interrupted, seen>>

\* External world changes: a deploy lands after the flow started.
WorldFlip ==
  /\ worldGatePass = TRUE
  /\ worldGatePass' = FALSE
  /\ UNCHANGED <<now, attempt, claimedAt, status, gateJournal, notifyJournal,
                 incidentOpen, deliveries, interrupted, pc, held, seen>>

\* External cancel / disable writes InterruptSignal deferred.
ExternalInterrupt ==
  /\ ~interrupted
  /\ Active
  /\ interrupted' = TRUE
  /\ UNCHANGED <<now, attempt, claimedAt, status, worldGatePass, gateJournal,
                 notifyJournal, incidentOpen, deliveries, pc, held, seen>>

\* Step 1: evaluate or replay gate.
GateStep(t) ==
  /\ pc[t] = "gate"
  /\ IF interrupted
       THEN /\ pc' = [pc EXCEPT ![t] = "cleanup"]
            /\ UNCHANGED <<status, gateJournal, claimedAt>>
       ELSE IF Journal /\ gateJournal = "pass"
         THEN /\ pc' = [pc EXCEPT ![t] = IF Fence THEN "act" ELSE "read"]
              /\ UNCHANGED <<status, gateJournal, claimedAt>>
         ELSE IF Journal /\ gateJournal = "suppressed"
           THEN /\ pc' = [pc EXCEPT ![t] = "finish"]
                /\ UNCHANGED <<status, gateJournal, claimedAt>>
           ELSE \* Evaluate live world state; journal it fenced on attempt if Journal = TRUE
                IF Fence /\ attempt # held[t]
                  THEN \* Lease lost: abandon attempt without writing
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
       ELSE \* Lease lost: abandon attempt cleanly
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

\* Durable finalizer on Workflow.interrupt: resolve any open incident fenced on attempt.
Cleanup(t) ==
  /\ pc[t] = "cleanup"
  /\ IF ~Fence \/ attempt = held[t]
       THEN /\ incidentOpen' = FALSE
            /\ status' = "cancelled"
            /\ claimedAt' = None
       ELSE UNCHANGED <<incidentOpen, status, claimedAt>>
  /\ pc' = [pc EXCEPT ![t] = "done"]
  /\ UNCHANGED <<now, attempt, worldGatePass, gateJournal, notifyJournal,
                 deliveries, interrupted, held, seen>>

\* Suspend/finish after notify: transition to incident_open (or cleanup if interrupted).
Finish(t) ==
  /\ pc[t] = "finish"
  /\ IF interrupted
       THEN /\ pc' = [pc EXCEPT ![t] = "cleanup"]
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
  \/ ExternalInterrupt
  \/ \E t \in Ticks :
       \/ Claim(t)
       \/ GateStep(t)
       \/ ActFenced(t)
       \/ ActRead(t)
       \/ ActWrite(t)
       \/ Cleanup(t)
       \/ Finish(t)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ now \in 1..MaxTime
  /\ deliveries \in Nat
  /\ status \in {"running", "incident_open", "suppressed", "cancelled"}
  /\ gateJournal \in {"none", "pass", "suppressed"}
  /\ pc \in [Ticks -> {"idle", "gate", "act", "read", "write", "cleanup", "finish", "done"}]

\* Notify sends at most once per run.
NoDoubleSend == deliveries <= 1

\* Once notify has fired, the run never flips to suppressed on replay.
NoDivergentReplay == ~(deliveries > 0 /\ status = "suppressed")

\* A cancelled run never leaves its opened incident open.
NoOrphanedIncident == (status = "cancelled") => ~incidentOpen

\* Vacuity: deliveries are reachable.
NeverSent == deliveries = 0
=============================================================================
