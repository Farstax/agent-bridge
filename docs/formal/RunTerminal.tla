---------------------------- MODULE RunTerminal ----------------------------
EXTENDS Naturals, TLC
\* Run admission precedes the three compare-and-swap terminal writers.
\* Rollback is stuttering before Admit. QueueStop models the receipt boundary.
VARIABLES status, winner, writes
vars == <<status, winner, writes>>
Init == /\ status = "none" /\ winner = "none" /\ writes = 0
Admit == /\ status = "none" /\ status' = "running"
         /\ UNCHANGED <<winner, writes>>
Finish(s) == /\ status = "running" /\ s \in {"done", "failed", "cancelled"}
             /\ status' = s /\ winner' = s /\ writes' = writes + 1
Next == Admit \/ (\E s \in {"done", "failed", "cancelled"}: Finish(s))
Spec == Init /\ [][Next]_vars
TypeOK == /\ status \in {"none", "running", "done", "failed", "cancelled"}
          /\ winner \in {"none", "done", "failed", "cancelled"} /\ writes \in Nat
OneTerminalWrite == writes <= 1
FirstWins == status \in {"none", "running"} \/ status = winner
NoTerminalBeforeAdmission == status = "none" => writes = 0
=============================================================================
