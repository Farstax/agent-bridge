-------------------------- MODULE MultiRoleFence --------------------------
EXTENDS FiniteSets, TLC
\* Each role fence is installed separately. Cleanup can fail; unknown must not
\* be mistaken for an admitted or safely released rollout. After an accepted
\* (healthy) rollout fails its own release and exits, a trusted owner may
\* recover only the fences that rollout installed; another owner may fence a
\* role this rollout no longer holds.
CONSTANT Roles, Other
VARIABLES held, phase, offline, foreignReleased, accepted, foreign, foreignRecovered
vars == <<held, phase, offline, foreignReleased, accepted, foreign, foreignRecovered>>
recovery == <<accepted, foreign, foreignRecovered>>
Init == /\ held = {} /\ phase = "acquiring" /\ offline = FALSE /\ foreignReleased = FALSE
        /\ accepted = FALSE /\ foreign = {} /\ foreignRecovered = FALSE
Acquire(r) == /\ phase = "acquiring" /\ r \in Roles \ held /\ held' = held \cup {r}
              /\ UNCHANGED <<phase, offline, foreignReleased>> /\ UNCHANGED recovery
Deny == /\ phase = "acquiring" /\ held # Roles /\ phase' = "unwinding"
        /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
Admit == /\ phase = "acquiring" /\ held = Roles /\ phase' = "contained"
         /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
Release(r, token) == /\ phase \in {"unwinding", "releasing"} /\ r \in held
                     /\ IF token = r THEN held' = held \ {r} ELSE held' = held
                     /\ foreignReleased' = (foreignReleased \/ (token # r /\ held' # held))
                     /\ UNCHANGED <<phase, offline>> /\ UNCHANGED recovery
CleanupSuccess == /\ phase = "unwinding" /\ held = {} /\ phase' = "deferred"
                  /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
CleanupFailure == /\ phase \in {"unwinding", "releasing"} /\ held # {} /\ phase' = "unknown"
                  /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
Offline == /\ phase = "contained" /\ held = Roles /\ phase' = "offline" /\ offline' = TRUE
           /\ UNCHANGED <<held, foreignReleased>> /\ UNCHANGED recovery
Healthy == /\ phase = "offline" /\ phase' = "releasing" /\ accepted' = TRUE
           /\ UNCHANGED <<held, offline, foreignReleased, foreign, foreignRecovered>>
ReleaseSuccess == /\ phase = "releasing" /\ held = {} /\ phase' = "done"
                  /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
\* After this rollout exited with fences unreleased, another owner may fence any role it no longer holds.
Intervene(r) == /\ phase \in {"unknown", "recovering"} /\ r \in Roles \ (held \cup foreign)
                /\ foreign' = foreign \cup {r}
                /\ UNCHANGED <<held, phase, offline, foreignReleased, accepted, foreignRecovered>>
\* A recovery pass preflights every role: any fence with a different owner stops it with no change.
Preflight == /\ phase = "unknown" /\ accepted
             /\ phase' = IF foreign = {} THEN "recovering" ELSE "action_required"
             /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
\* Each role is released only if its fence was installed by the recorded owner.
RecoverRole(r) == /\ phase = "recovering" /\ r \in held
                  /\ held' = held \ {r}
                  /\ UNCHANGED <<phase, offline, foreignReleased>> /\ UNCHANGED recovery
\* A busy role ends the pass; the next pass starts again from preflight.
RecoverBusy == /\ phase = "recovering" /\ held # {} /\ phase' = "unknown"
               /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
RecoverDone == /\ phase = "recovering" /\ held = {} /\ phase' = "done"
               /\ UNCHANGED <<held, offline, foreignReleased>> /\ UNCHANGED recovery
Next == (\E r \in Roles: Acquire(r) \/ (\E token \in Roles \cup {Other}: Release(r, token))) \/ Deny \/ Admit \/ CleanupSuccess \/ CleanupFailure \/ Offline \/ Healthy \/ ReleaseSuccess
        \/ (\E r \in Roles: Intervene(r) \/ RecoverRole(r)) \/ Preflight \/ RecoverBusy \/ RecoverDone
Spec == Init /\ [][Next]_vars
TypeOK == /\ held \subseteq Roles /\ phase \in {"acquiring", "unwinding", "deferred", "contained", "offline", "releasing", "unknown", "recovering", "action_required", "done"}
          /\ offline \in BOOLEAN /\ foreignReleased \in BOOLEAN /\ accepted \in BOOLEAN /\ foreign \subseteq Roles /\ foreignRecovered \in BOOLEAN
FullFenceBeforeOffline == phase = "offline" => held = Roles
NoForeignRelease == ~foreignReleased
DeferredUnfenced == phase = "deferred" => held = {}
RecoveryOnlyAfterAcceptance == phase = "recovering" => accepted
NoForeignRecovery == ~foreignRecovered
RecoveredUnfenced == phase = "done" => held = {}
=============================================================================
