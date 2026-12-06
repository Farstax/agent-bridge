---------------------------- MODULE QueueStop ----------------------------
EXTENDS Naturals, FiniteSets, TLC
\* One conversation lane, its accepted queue and the owner processes that may
\* serve it. Every surface uses this one policy (BridgeDb.recoverLane,
\* EventStore.settleAcceptedRun, queueDisposition.ts).
\* Atomic actions abstract SQLite transactions. An owner is one process
\* incarnation: it never returns from the dead. A lapsed lease says nothing
\* about whether its owner or the owner's provider process is alive.
\* Capacity deferral is a separate successor epoch. This model abstracts
\* provider steering outcomes; it does not model authorized augment
\* stop-and-resume, prompt composition or attachment preservation.
CONSTANTS Owners, None, Items, LegacyItems
VARIABLES
  alive,       \* owner process incarnations that still exist
  lane,        \* current lane owner
  lapsed,      \* the lane lease has expired
  queue,       \* queued | claimed | retired | discarded, per item
  claim,       \* claiming owner, per item
  run,         \* the item's own Run
  mark,        \* steered_run_id: submitted into another item's running turn
  effects,     \* how often a provider received the item's instruction
  provider,    \* outstanding admitted-Run containment fence (not a current marker read)
  stop,
  hiccups,     \* bounded transient failures: admission rollback, promptRequired
  stalls,      \* bounded stalls of a live owner past its lease
  overlap,     \* history: a Run started beside a live provider
  fence        \* the item whose Run is being contained by Interrupt, or 0
vars == <<alive, lane, lapsed, queue, claim, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
Terminal == {"done", "failed", "cancelled"}
Open(i) == queue[i] \in {"queued", "claimed"}
Running == {i \in Items : run[i] = "running"}
Holds(o) == lane = o /\ o \in alive

Init == /\ alive = Owners /\ lane = None /\ lapsed = FALSE
        /\ queue = [i \in Items |-> "queued"] /\ claim = [i \in Items |-> None]
        /\ run = [i \in Items |-> IF i \in LegacyItems THEN "failed" ELSE "none"] /\ mark = [i \in Items |-> FALSE]
        /\ effects = [i \in Items |-> IF i \in LegacyItems THEN 1 ELSE 0] /\ provider = FALSE
        /\ stop = FALSE /\ hiccups = 0 /\ stalls = 0 /\ overlap = FALSE /\ fence = 0

Acquire(o) == /\ o \in alive /\ lane = None /\ \E i \in Items : Open(i)
              /\ lane' = o /\ lapsed' = FALSE
              /\ UNCHANGED <<alive, queue, claim, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
\* A live owner may be paused or stalled past its lease, then renew it.
Lapse == /\ lane # None /\ ~lapsed /\ lapsed' = TRUE
         /\ IF lane \in alive THEN stalls < 2 /\ stalls' = stalls + 1 ELSE stalls' = stalls
         /\ UNCHANGED <<alive, lane, queue, claim, run, mark, effects, provider, stop, hiccups, overlap, fence>>
Renew(o) == /\ Holds(o) /\ lapsed /\ lapsed' = FALSE
            /\ UNCHANGED <<alive, lane, queue, claim, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
\* A supervised owner always remains or restarts; the provider may outlive its owner.
Crash(o) == /\ o \in alive /\ Cardinality(alive) > 1 /\ alive' = alive \ {o}
            /\ UNCHANGED <<lane, lapsed, queue, claim, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
OrphanExit == /\ provider /\ lane \notin alive /\ provider' = FALSE
              /\ UNCHANGED <<alive, lane, lapsed, queue, claim, run, mark, effects, stop, hiccups, stalls, overlap, fence>>
\* recoverLane: expiry cannot displace a live admitted owner before containment.
\* Settles the Run, releases the dead claims and frees the lane atomically.
\* provider abstracts the unresolved admitted containment link; after owner
\* exit OrphanExit abstracts its resolution within the observable boundary.
Contained == ~provider /\ (Running = {} \/ lane \notin alive)
Recover(o) == /\ o \in alive /\ lane # None /\ lane # o /\ lapsed /\ Contained
              /\ lane' = None /\ lapsed' = FALSE
              /\ run' = [i \in Items |-> IF run[i] = "running" THEN "failed" ELSE run[i]]
              /\ queue' = [i \in Items |-> IF queue[i] = "claimed" /\ claim[i] = lane THEN "queued" ELSE queue[i]]
              /\ claim' = [i \in Items |-> IF claim[i] = lane THEN None ELSE claim[i]]
              /\ fence' = 0 \* in-memory fence of the dead owner
              /\ UNCHANGED <<alive, mark, effects, provider, stop, hiccups, stalls, overlap>>
Claim(o, i) == /\ Holds(o) /\ queue[i] = "queued" /\ Running = {} /\ fence = 0 /\ ~provider
               /\ \A j \in Items : j < i => ~Open(j)
               /\ queue' = [queue EXCEPT ![i] = "claimed"] /\ claim' = [claim EXCEPT ![i] = o]
               /\ UNCHANGED <<alive, lane, lapsed, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
Owned(o, i) == Holds(o) /\ queue[i] = "claimed" /\ claim[i] = o
\* The Run and its queue link commit together, before the provider starts.
Admit(o, i) == /\ Owned(o, i) /\ run[i] = "none" /\ ~mark[i]
               /\ run' = [run EXCEPT ![i] = "running"] /\ effects' = [effects EXCEPT ![i] = @ + 1]
               /\ overlap' = (overlap \/ provider) /\ provider' = TRUE /\ lapsed' = FALSE
               /\ UNCHANGED <<alive, lane, queue, claim, mark, stop, hiccups, stalls, fence>>
AdmissionRollback(o, i) == /\ Owned(o, i) /\ run[i] = "none" /\ ~mark[i] /\ hiccups < 1
                           /\ queue' = [queue EXCEPT ![i] = "queued"] /\ claim' = [claim EXCEPT ![i] = None]
                           /\ hiccups' = hiccups + 1
                           /\ UNCHANGED <<alive, lane, lapsed, run, mark, effects, provider, stop, stalls, overlap, fence>>
\* Steering: the mark commits before the provider boundary. The provider may or
\* may not have read the text by the time the acknowledgement arrives or is lost.
Steer(o, i) == /\ Holds(o) /\ Running # {} /\ fence = 0 /\ queue[i] = "queued" /\ run[i] = "none" /\ ~mark[i]
               /\ queue' = [queue EXCEPT ![i] = "claimed"] /\ claim' = [claim EXCEPT ![i] = o]
               /\ mark' = [mark EXCEPT ![i] = TRUE]
               /\ \E read \in {0, 1} : effects' = [effects EXCEPT ![i] = @ + read]
               /\ UNCHANGED <<alive, lane, lapsed, run, provider, stop, hiccups, stalls, overlap, fence>>
\* Injected or uncertain: the row retires. It never returns to the queue.
SteerSettled(o, i) == /\ Owned(o, i) /\ mark[i]
                      /\ queue' = [queue EXCEPT ![i] = "retired"] /\ claim' = [claim EXCEPT ![i] = None]
                      /\ UNCHANGED <<alive, lane, lapsed, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
\* promptRequired is the provider's proof that it did not read the text.
NotInjected(o, i) == /\ Owned(o, i) /\ mark[i] /\ effects[i] = 0 /\ hiccups < 1
                     /\ mark' = [mark EXCEPT ![i] = FALSE] /\ hiccups' = hiccups + 1
                     /\ queue' = [queue EXCEPT ![i] = "queued"] /\ claim' = [claim EXCEPT ![i] = None]
                     /\ UNCHANGED <<alive, lane, lapsed, run, effects, provider, stop, stalls, overlap, fence>>
\* settleAcceptedRun: terminal Run and row retirement are one transaction.
Finish(o, i, s) == /\ Owned(o, i) /\ run[i] = "running" /\ s \in Terminal /\ ((stop \/ fence = i) => s = "cancelled")
                   /\ run' = [run EXCEPT ![i] = s]
                   /\ queue' = [queue EXCEPT ![i] = "retired"] /\ claim' = [claim EXCEPT ![i] = None]
                   /\ UNCHANGED <<alive, lane, lapsed, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
\* containLaneRun: the owner resolves attributed processes, then clears the
\* existing exact admitted acquisition link. It may need any number of attempts;
\* terminal settlement alone cannot clear this abstract fence.
EndProcesses(o) == /\ Holds(o) /\ provider /\ Running = {} /\ provider' = FALSE
                   /\ UNCHANGED <<alive, lane, lapsed, queue, claim, run, mark, effects, stop, hiccups, stalls, overlap, fence>>
\* retireAdmittedMessages: the next claimant reads evidence, never the prompt.
Retire(o, i) == /\ Owned(o, i) /\ (run[i] \in Terminal \/ (mark[i] /\ Running = {}))
                /\ queue' = [queue EXCEPT ![i] = "retired"] /\ claim' = [claim EXCEPT ![i] = None]
                /\ UNCHANGED <<alive, lane, lapsed, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
Unlock(o) == /\ Holds(o) /\ Running = {} /\ fence = 0 /\ ~provider /\ \A i \in Items : ~Open(i)
             /\ lane' = None /\ lapsed' = FALSE
             /\ UNCHANGED <<alive, queue, claim, run, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>
\* Interrupt contains the running Run at any step, whatever steering is in
\* flight, and keeps queued input. Its abort fence names a lane, so the lane
\* serves nothing else until the containment has ended.
Interrupt(o) == /\ Holds(o) /\ fence = 0 /\ \E i \in Running : fence' = i
                /\ UNCHANGED <<alive, lane, lapsed, queue, claim, run, mark, effects, provider, stop, hiccups, stalls, overlap>>
Contain(o) == /\ Holds(o) /\ fence # 0 /\ run[fence] \in Terminal /\ ~provider /\ fence' = 0
              /\ UNCHANGED <<alive, lane, lapsed, queue, claim, run, mark, effects, provider, stop, hiccups, stalls, overlap>>
\* User Stop discards accepted work and requires the running Run to end cancelled.
Stop == /\ ~stop /\ stop' = TRUE
        /\ queue' = [i \in Items |-> IF Open(i) THEN "discarded" ELSE queue[i]]
        /\ claim' = [i \in Items |-> None]
        /\ UNCHANGED <<alive, lane, lapsed, run, mark, effects, provider, hiccups, stalls, overlap, fence>>
FinishStopped(o) == /\ Holds(o) /\ stop /\ \E i \in Running :
                         run' = [run EXCEPT ![i] = "cancelled"]
                    /\ UNCHANGED <<alive, lane, lapsed, queue, claim, mark, effects, provider, stop, hiccups, stalls, overlap, fence>>

Serve(o) == \/ Acquire(o) \/ Recover(o) \/ Unlock(o) \/ FinishStopped(o) \/ Contain(o) \/ EndProcesses(o)
            \/ \E i \in Items : Claim(o, i) \/ Admit(o, i) \/ SteerSettled(o, i) \/ Retire(o, i)
                                \/ \E s \in Terminal : Finish(o, i, s)
Next == \/ Lapse \/ OrphanExit \/ Stop
        \/ \E o \in Owners : \/ Serve(o) \/ Renew(o) \/ Crash(o) \/ Interrupt(o)
                             \/ \E i \in Items : AdmissionRollback(o, i) \/ Steer(o, i) \/ NotInjected(o, i)
\* A live process keeps serving, an orphaned provider eventually exits and an
\* unrenewed lease eventually lapses. A live owner stalls finitely often; nothing
\* assumes that a given owner lives.
Fairness == /\ WF_vars(OrphanExit)
            /\ WF_vars(lane \notin alive /\ Lapse)
            /\ \A o \in Owners : SF_vars(Serve(o))
Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK == /\ alive \subseteq Owners /\ lane \in Owners \cup {None} /\ lapsed \in BOOLEAN
          /\ queue \in [Items -> {"queued", "claimed", "retired", "discarded"}]
          /\ claim \in [Items -> Owners \cup {None}] /\ run \in [Items -> {"none", "running"} \cup Terminal]
          /\ mark \in [Items -> BOOLEAN] /\ effects \in [Items -> 0..2] /\ provider \in BOOLEAN
          /\ stop \in BOOLEAN /\ hiccups \in 0..1 /\ stalls \in 0..2 /\ overlap \in BOOLEAN /\ fence \in Items \cup {0}
\* Admission and steering together deliver an instruction at most once.
AtMostOneEffect == \A i \in Items : effects[i] <= 1
\* Lease expiry never puts a second Run beside a live provider.
NoSecondProvider == ~overlap
\* An abort never reaches a Run other than the one it was issued for.
NoStaleAbort == fence # 0 => Running \subseteq {fence}
\* The lane is never free, and Stop has nothing to confirm, beside a live process.
LaneCoversProcesses == provider => lane # None
OneRunningRun == Cardinality(Running) <= 1
RunningRunHasLane == Running # {} => lane # None
NoRetirementWithoutEvidence == \A i \in Items : queue[i] = "retired" => run[i] \in Terminal \/ mark[i]
MarkedNeverAdmitted == \A i \in Items : ~(mark[i] /\ run[i] # "none")
\* Recovery progress: every accepted item reaches a disposition, every Run ends
\* and the lane is freed, whichever owner dies at whichever step.
EveryItemSettles == \A i \in Items : <>(~Open(i))
EveryRunEnds == \A i \in Items : (run[i] = "running") ~> (run[i] \in Terminal)
LaneIsFreed == []<>(lane = None \/ \E i \in Items : Open(i))
=============================================================================
