--------------------------- MODULE EventReceipt ---------------------------
EXTENDS Naturals, TLC
\* One retained event receipt, its independent reply receipt and opted-in
\* resumption, plus an external delivery claim whose interrupted outcome is
\* settled with Finish("ambiguous"), never another Claim. Actual SQLite transactions and external effects are tested at
\* their owning boundaries. "done" origin abstracts a usable retained binding.
VARIABLES kind, status, links, dispatches, ambiguousEver, yielded,
          replyReceipt, origin, resume, resumeClaims, reader
vars == <<kind, status, links, dispatches, ambiguousEver, yielded,
          replyReceipt, origin, resume, resumeClaims, reader>>
Terminal == {"completed", "failed", "cancelled", "ambiguous"}
Init == /\ kind \in {"ingress", "task", "question", "delivery"}
        /\ status = "absent" /\ links = 0 /\ dispatches = 0
        /\ ambiguousEver = FALSE /\ yielded = FALSE
        /\ replyReceipt = "absent" /\ origin = "running"
        /\ resume = "absent" /\ resumeClaims = 0 /\ reader = "unshown"
Receive == /\ status = "absent" /\ status' = "received"
           /\ UNCHANGED <<kind, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resume, resumeClaims, reader>>
Duplicate == /\ status # "absent" /\ UNCHANGED vars
Claim == /\ status = "received" /\ status' = "dispatching" /\ dispatches' = dispatches + 1
         /\ UNCHANGED <<kind, links, ambiguousEver, yielded, replyReceipt, origin, resume, resumeClaims, reader>>
Link == /\ links = 0
        /\ ((kind = "ingress" /\ status \in {"received", "dispatching", "completed"})
            \/ (kind = "task" /\ status = "dispatching"))
        /\ links' = 1 /\ status' = IF status = "completed" THEN status ELSE "run_created"
        /\ UNCHANGED <<kind, dispatches, ambiguousEver, yielded, replyReceipt, origin, resume, resumeClaims, reader>>
Yield == /\ kind = "task" /\ status = "run_created" /\ ~yielded
         /\ yielded' = TRUE /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, replyReceipt, origin, resume, resumeClaims, reader>>
Advance == /\ kind = "task" /\ status = "run_created" /\ yielded /\ links < 2
           /\ links' = links + 1 /\ yielded' = FALSE
           /\ UNCHANGED <<kind, status, dispatches, ambiguousEver, replyReceipt, origin, resume, resumeClaims, reader>>
\* A positively correlated child report completes the exact yielded parent.
\* Advance and finish are atomic; the unadmitted ordinary wake is retired
\* in the same transaction (its claim state is abstracted here).
CompleteFromReport == /\ kind = "task" /\ status = "run_created" /\ yielded /\ links < 2
                      /\ links' = links + 1 /\ yielded' = FALSE /\ status' = "completed"
                      /\ UNCHANGED <<kind, dispatches, ambiguousEver, replyReceipt, origin, resume, resumeClaims, reader>>
Finish(s) == /\ kind # "question" /\ status \in {"dispatching", "run_created"} /\ s \in Terminal
             /\ (kind # "task" \/ s # "completed" \/ (links > 0 /\ ~yielded))
             /\ status' = s /\ ambiguousEver' = (ambiguousEver \/ (s = "ambiguous"))
             /\ UNCHANGED <<kind, links, dispatches, yielded, replyReceipt, origin, resume, resumeClaims, reader>>
\* A full/refused queue leaves both receipts unchanged. A successful reply
\* atomically closes its question and creates the separate durable queue row.
Reply == /\ kind = "question" /\ status = "dispatching" /\ replyReceipt = "absent"
         /\ status' = "completed" /\ replyReceipt' = "queued"
         /\ UNCHANGED <<kind, links, dispatches, ambiguousEver, yielded, origin, resume, resumeClaims, reader>>
AdmitReply == /\ replyReceipt = "queued" /\ replyReceipt' = "admitted"
              /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, origin, resume, resumeClaims, reader>>
SettleReply == /\ replyReceipt \in {"queued", "admitted"} /\ replyReceipt' = "terminal"
               /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, origin, resume, resumeClaims, reader>>
CancelQuestion == /\ kind = "question" /\ status = "dispatching" /\ status' = "cancelled"
                  /\ UNCHANGED <<kind, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resume, resumeClaims, reader>>
ResumeEligible == (kind = "task" /\ status \in Terminal) \/
                  (kind = "question" /\ status \in {"dispatching", "completed"})
RequestResume == /\ ResumeEligible /\ resume = "absent" /\ resume' = "received"
                 /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resumeClaims, reader>>
SettleOrigin == /\ origin = "running" /\ origin' \in {"done", "invalid"}
                /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, resume, resumeClaims, reader>>
RevokeOrigin == /\ origin = "done" /\ origin' = "invalid"
                /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, resume, resumeClaims, reader>>
AdmitResume == /\ resume = "received" /\ origin = "done" /\ ResumeEligible
               /\ (kind # "task" \/ reader # "running")
               /\ resume' = "queued" /\ resumeClaims' = resumeClaims + 1
               /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, reader>>
RefuseResume == /\ resume \in {"received", "queued"}
                /\ (origin = "invalid" \/ ~ResumeEligible) /\ resume' = "refused"
                /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resumeClaims, reader>>
ExecuteResume == /\ resume = "queued" /\ origin = "done" /\ ResumeEligible /\ resume' = "terminal"
                 /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resumeClaims, reader>>
\* The exact active reader records a shown pending report. Its existing
\* lane-fenced normal settlement retires that received wake without a claim.
ShowReport == /\ kind = "task" /\ resume = "received" /\ reader \in {"unshown", "failed"}
              /\ reader' = "running"
              /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resume, resumeClaims>>
ReaderFailed == /\ reader = "running" /\ reader' = "failed"
                /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resume, resumeClaims>>
ReaderDone == /\ reader = "running" /\ reader' = "done"
              /\ resume' = IF resume = "received" THEN "handled" ELSE resume
              /\ UNCHANGED <<kind, status, links, dispatches, ambiguousEver, yielded, replyReceipt, origin, resumeClaims>>
Next == Receive \/ Duplicate \/ Claim \/ Link \/ Yield \/ Advance \/ CompleteFromReport \/ Reply \/ AdmitReply \/ SettleReply \/ CancelQuestion
        \/ RequestResume \/ SettleOrigin \/ RevokeOrigin \/ AdmitResume \/ RefuseResume \/ ExecuteResume
        \/ ShowReport \/ ReaderFailed \/ ReaderDone
        \/ (\E s \in Terminal: Finish(s))
Spec == Init /\ [][Next]_vars
TypeOK == /\ kind \in {"ingress", "task", "question", "delivery"}
          /\ status \in {"absent", "received", "dispatching", "run_created"} \cup Terminal
          /\ links \in 0..2 /\ ambiguousEver \in BOOLEAN /\ yielded \in BOOLEAN
          /\ dispatches \in Nat /\ replyReceipt \in {"absent", "queued", "admitted", "terminal"}
          /\ origin \in {"running", "done", "invalid"}
          /\ resume \in {"absent", "received", "queued", "refused", "terminal", "handled"} /\ resumeClaims \in Nat
          /\ reader \in {"unshown", "running", "failed", "done"}
OneDispatch == dispatches <= 1
AmbiguityTerminal == ambiguousEver => status = "ambiguous"
NoPrematureTaskCompletion == (kind = "task" /\ status = "completed") => (links > 0 /\ ~yielded)
OneQuestionReply == (kind = "question" /\ status = "completed") <=> (replyReceipt # "absent")
OneResume == /\ resumeClaims <= 1
             /\ (kind = "task" /\ resume # "absent" => status \in Terminal)
             /\ (resume \in {"queued", "terminal"} => resumeClaims = 1)
NoWakeAfterHandled == resume = "handled" => (resumeClaims = 0 /\ reader = "done")
=============================================================================
