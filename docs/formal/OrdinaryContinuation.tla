---------------------- MODULE OrdinaryContinuation ----------------------
EXTENDS Naturals, TLC
\* One ordinary continuation, including proven pre-submission capacity rejection.
\* Provider evidence is abstracted by the distinct rejection action; an
\* ambiguous/submitted failure can only settle unresolved, never rotate.
CONSTANT Tokens, NoToken, Providers, NoProvider
VARIABLES state, token, successor, fenced, stopped, outcome, used, retired,
          origin, selected, switched, authorised, lock, capacityWaiting, executionProvider, bindingCleared
lifecycle == <<state, token, successor, fenced, stopped, outcome, used, retired>>
policy == <<origin, selected, switched, authorised, lock, capacityWaiting, bindingCleared>>
vars == <<lifecycle, policy, executionProvider>>

Dispositions == {"complete", "continue", "blocked", "unresolved"}
DesiredProvider == IF switched THEN selected ELSE origin
Allowed(p) == p \in authorised /\ (lock = NoProvider \/ p = lock)
Eligible(t) == state = "claimed" /\ token = t /\ ~successor /\ ~fenced /\ ~stopped

Init == /\ state = "pending" /\ token = NoToken /\ successor = FALSE
        /\ fenced = FALSE /\ stopped = FALSE /\ outcome = "none" /\ used = {} /\ retired = {}
        \* A fallback may have scheduled this wake with a different stored preference.
        /\ origin \in Providers /\ selected \in Providers /\ switched = FALSE
        /\ authorised \in SUBSET Providers /\ lock \in Providers \cup {NoProvider}
        /\ capacityWaiting \in BOOLEAN
        /\ executionProvider = NoProvider /\ bindingCleared = FALSE
Fence == /\ ~fenced /\ fenced' = TRUE
         /\ UNCHANGED <<state, token, successor, stopped, outcome, used, retired, policy, executionProvider>>
Unfence == /\ fenced /\ fenced' = FALSE
           /\ UNCHANGED <<state, token, successor, stopped, outcome, used, retired, policy, executionProvider>>
\* Deliberate selection is evidence distinct from a differing stored preference.
\* A second switch back does not erase that evidence.
Select(p) == /\ state \in {"pending", "claimed"} /\ ~successor /\ ~fenced /\ ~stopped
             /\ p \in Providers /\ Allowed(p) /\ p # selected
             /\ selected' = p /\ switched' = TRUE
             /\ UNCHANGED <<lifecycle, origin, authorised, lock, capacityWaiting, executionProvider, bindingCleared>>
\* A deliberate same-provider Rotate advances the generation and clears the
\* binding. The accepted objective is abstracted as already proven here.
Rotate == /\ state = "pending" /\ ~successor /\ ~fenced /\ ~stopped
          /\ ~capacityWaiting /\ ~bindingCleared /\ selected = origin
          /\ bindingCleared' = TRUE /\ switched' = TRUE
          /\ UNCHANGED <<lifecycle, origin, selected, authorised, lock, capacityWaiting, executionProvider>>
\* Effective configuration may differ at admission. Freeze the policy after
\* admission in this abstraction; it represents the admission-time decision.
Configure(a, l) == /\ state \in {"pending", "claimed"} /\ ~successor /\ ~fenced /\ ~stopped
                   /\ a \in SUBSET Providers /\ l \in Providers \cup {NoProvider}
                   /\ authorised' = a /\ lock' = l
                   /\ UNCHANGED <<lifecycle, origin, selected, switched, capacityWaiting, executionProvider, bindingCleared>>
\* Another accepted objective can establish a durable capacity wait after
\* this wake is claimed but before it obtains the Workstream lane.
CapacityWaitEstablished == /\ ~capacityWaiting /\ ~successor /\ state \in {"pending", "claimed"}
                           /\ capacityWaiting' = TRUE
                           /\ UNCHANGED <<lifecycle, origin, selected, switched, authorised, lock, executionProvider, bindingCleared>>
CapacityRecovered == /\ capacityWaiting /\ capacityWaiting' = FALSE
                    /\ UNCHANGED <<lifecycle, origin, selected, switched, authorised, lock, executionProvider, bindingCleared>>
Claim(t) == /\ state = "pending" /\ ~fenced /\ ~stopped /\ t \in Tokens \ used
            /\ state' = "claimed" /\ token' = t /\ used' = used \cup {t}
            /\ UNCHANGED <<successor, fenced, stopped, outcome, retired, policy, executionProvider>>
Admit(t, p) == /\ Eligible(t)
               /\ ~capacityWaiting
               /\ (~bindingCleared \/ switched)
               /\ p = DesiredProvider
               /\ Allowed(p)
               /\ successor' = TRUE /\ executionProvider' = p
               /\ UNCHANGED <<state, token, fenced, stopped, outcome, used, retired, policy>>
\* A missing or locked-out provider is an unresolved blocker, not completion.
ConfigurationBlocked(t) == /\ Eligible(t) /\ ~Allowed(DesiredProvider)
                           /\ state' = "failed" /\ outcome' = "unresolved"
                           /\ UNCHANGED <<token, successor, fenced, stopped, used, retired, policy, executionProvider>>
\* Only a provider-capacity refusal proven not to have executed the
\* admitted objective authorises rotating the successor and claim.
CapacityRejected(t) == /\ state = "claimed" /\ token = t /\ successor /\ ~fenced /\ ~stopped
                       /\ state' = "pending" /\ token' = NoToken /\ successor' = FALSE
                       /\ retired' = retired \cup {token} /\ executionProvider' = NoProvider
                       /\ UNCHANGED <<fenced, stopped, outcome, used, policy>>
\* A different accepted objective in the same Workstream may own a provider
\* capacity wait when this wake is claimed. Return the exact claim to pending
\* before admission; do not terminally fail or extend its original expiry.
CapacityWaitBeforeAdmission(t) == /\ state = "claimed" /\ token = t /\ ~successor
                                  /\ capacityWaiting /\ ~fenced /\ ~stopped
                                  /\ state' = "pending" /\ token' = NoToken
                                  /\ retired' = retired \cup {token}
                                  /\ UNCHANGED <<successor, fenced, stopped, outcome, used, policy, executionProvider>>
Reclaim == /\ state = "claimed" /\ ~successor /\ ~fenced
           /\ state' = "pending" /\ token' = NoToken /\ retired' = retired \cup {token}
           /\ UNCHANGED <<successor, fenced, stopped, outcome, used, policy, executionProvider>>
Stop == /\ state \in {"pending", "claimed"} /\ ~fenced
        /\ state' = "cancelled" /\ stopped' = TRUE
        /\ UNCHANGED <<token, successor, fenced, outcome, used, retired, policy, executionProvider>>
Expire == /\ state = "pending" /\ ~fenced
          /\ state' = "expired"
          /\ UNCHANGED <<token, successor, fenced, stopped, outcome, used, retired, policy, executionProvider>>
Settle(t, result) == /\ state = "claimed" /\ token = t /\ successor /\ ~fenced
                     /\ result \in Dispositions
                     /\ state' = IF result = "unresolved" THEN "failed" ELSE "completed"
                     /\ outcome' = result
                     /\ UNCHANGED <<token, successor, fenced, stopped, used, retired, policy, executionProvider>>
Next == Fence \/ Unfence \/ Reclaim \/ Stop \/ Expire \/ Rotate
        \/ (\E p \in Providers: Select(p))
        \/ (\E a \in SUBSET Providers, l \in Providers \cup {NoProvider}: Configure(a, l))
        \/ CapacityWaitEstablished \/ CapacityRecovered
        \/ (\E t \in Tokens: Claim(t) \/ ConfigurationBlocked(t) \/ CapacityRejected(t)
             \/ CapacityWaitBeforeAdmission(t)
             \/ (\E p \in Providers: Admit(t, p))
             \/ (\E r \in Dispositions: Settle(t, r)))
\* Progress assumes that stale claims are reclaimed, admitted successors end and
\* the role fence is not held for ever. It does not assume that any dispatcher
\* callback returns: the durable successor alone settles the wake.
Fairness == /\ SF_vars(Reclaim)
            /\ WF_vars(\E t \in Tokens: CapacityWaitBeforeAdmission(t))
            /\ SF_vars(\E t \in Tokens, r \in Dispositions : Settle(t, r))
            /\ WF_vars(Unfence)
Spec == Init /\ [][Next]_vars /\ Fairness
TypeOK == /\ state \in {"pending", "claimed", "completed", "failed", "expired", "cancelled"}
          /\ token \in Tokens \cup {NoToken} /\ successor \in BOOLEAN
          /\ fenced \in BOOLEAN /\ stopped \in BOOLEAN
          /\ outcome \in Dispositions \cup {"none"}
          /\ used \subseteq Tokens /\ retired \subseteq used
          /\ origin \in Providers /\ selected \in Providers /\ switched \in BOOLEAN
          /\ authorised \subseteq Providers /\ lock \in Providers \cup {NoProvider}
          /\ capacityWaiting \in BOOLEAN
          /\ executionProvider \in Providers \cup {NoProvider}
          /\ bindingCleared \in BOOLEAN
NoFalseCompletion == state = "completed" => successor /\ outcome \in {"complete", "continue", "blocked"}
NoRequeueAfterAdmission == successor => state # "pending"
NoRetiredClaim == state = "claimed" => token \notin retired
StopIsTerminal == stopped => state = "cancelled"
NoUnauthorisedAdmission == successor => executionProvider \in Providers /\ Allowed(executionProvider)
NoAdmissionWhileCapacityWait == successor => ~capacityWaiting
ProviderSelectionRespected == successor => executionProvider = DesiredProvider
\* A claimed wake never stays claimed for ever, whatever its dispatcher reported.
ClaimSettles == (state = "claimed") ~> (state # "claimed")
\* Enabledness, not eventual execution: a valid claimed wake must have an
\* admission transition even after a deliberate switch away from its origin.
ValidAdmissionEnabled == (token \in Tokens /\ Eligible(token) /\ Allowed(DesiredProvider) /\ ~capacityWaiting)
                         => ENABLED Admit(token, DesiredProvider)
RotationSafety == (~bindingCleared /\ bindingCleared') => state = "pending"
RotationBeforeClaim == [][RotationSafety]_vars
=============================================================================
