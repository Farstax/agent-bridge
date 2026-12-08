--------------------------- MODULE EventReceipt ---------------------------
EXTENDS Naturals, TLC
\* One retained receipt key. Collaboration tasks keep the same receipt
\* over bounded, authorised successor admission; questions close atomically
\* with acceptance of a reply. SQLite transactions and external effects
\* remain concrete-test boundaries.
VARIABLES kind, status, links, dispatches, ambiguousEver, yielded, replies
vars == <<kind, status, links, dispatches, ambiguousEver, yielded, replies>>
Terminal == {"completed", "failed", "cancelled", "ambiguous"}
Init == /\ kind \in {"ingress", "task", "question"}
        /\ status = "absent" /\ links = 0 /\ dispatches = 0
        /\ ambiguousEver = FALSE /\ yielded = FALSE /\ replies = 0
Receive == /\ status = "absent" /\ status' = "received"
           /\ UNCHANGED <<kind, links, dispatches, ambiguousEver, yielded, replies>>
Duplicate == /\ status # "absent" /\ UNCHANGED vars
Claim == /\ status = "received" /\ status' = "dispatching" /\ dispatches' = dispatches + 1
         /\ UNCHANGED <<kind, links, ambiguousEver, yielded, replies>>
Link == /\ links = 0
        /\ ((kind = "ingress" /\ status \in {"received", "dispatching", "completed"})
            \/ (kind = "task" /\ status = "dispatching"))
        /\ links' = 1 /\ status' = IF status = "completed" THEN status ELSE "run_created"
        /\ UNCHANGED <<kind, dispatches, ambiguousEver, yielded, replies>>
Yield == /\ kind = "task" /\ status = "run_created" /\ ~yielded
         /\ yielded' = TRUE /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, replies>>
Advance == /\ kind = "task" /\ status = "run_created" /\ yielded /\ links < 2
           /\ links' = links + 1 /\ yielded' = FALSE
           /\ UNCHANGED <<kind, status, dispatches, ambiguousEver, replies>>
Finish(s) == /\ kind # "question" /\ status \in {"dispatching", "run_created"} /\ s \in Terminal
             /\ (kind # "task" \/ s # "completed" \/ (links > 0 /\ ~yielded))
             /\ status' = s /\ ambiguousEver' = (ambiguousEver \/ (s = "ambiguous"))
             /\ UNCHANGED <<kind, links, dispatches, yielded, replies>>
Reply == /\ kind = "question" /\ status = "dispatching"
         /\ status' = "completed" /\ replies' = replies + 1
         /\ UNCHANGED <<kind, links, dispatches, ambiguousEver, yielded>>
Next == Receive \/ Duplicate \/ Claim \/ Link \/ Yield \/ Advance \/ Reply
        \/ (\E s \in Terminal: Finish(s))
Spec == Init /\ [][Next]_vars
TypeOK == /\ kind \in {"ingress", "task", "question"}
          /\ status \in {"absent", "received", "dispatching", "run_created"} \cup Terminal
          /\ links \in 0..2 /\ ambiguousEver \in BOOLEAN /\ yielded \in BOOLEAN
          /\ dispatches \in Nat /\ replies \in Nat
OneDispatch == dispatches <= 1
AmbiguityTerminal == ambiguousEver => status = "ambiguous"
NoPrematureTaskCompletion == (kind = "task" /\ status = "completed") => (links > 0 /\ ~yielded)
OneQuestionReply == /\ replies <= 1
                    /\ ((kind = "question" /\ status = "completed") <=> (replies = 1))
=============================================================================
