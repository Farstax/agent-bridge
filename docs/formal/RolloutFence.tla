---------------------------- MODULE RolloutFence ----------------------------
EXTENDS FiniteSets, TLC
CONSTANT Roles, InteractiveRole
VARIABLES fences, writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy,
          nativeReceipt, nativeSeen, earlyNativeRelease, earlyNativeClaim, direct, notification, reset
rolloutVars == <<fences, writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
nativeVars == <<nativeReceipt, nativeSeen, earlyNativeRelease, earlyNativeClaim>>
directVars == <<direct, notification, reset>>
vars == <<rolloutVars, nativeVars, directVars>>
Init == /\ fences = {} /\ writers = Roles /\ phase = "admitting"
        /\ offlineTouched = FALSE /\ accepted = FALSE /\ gateOpen = TRUE /\ earlyAdmission = FALSE /\ legacy \in BOOLEAN
        /\ nativeReceipt = "received" /\ nativeSeen = FALSE /\ earlyNativeRelease = FALSE /\ earlyNativeClaim = FALSE
        /\ direct = "absent" /\ notification = "absent" /\ reset = "absent"
CloseGate == /\ phase = "admitting" /\ gateOpen /\ gateOpen' = FALSE
             /\ UNCHANGED <<fences, writers, phase, offlineTouched, accepted, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Fence(r) == /\ phase = "admitting" /\ ~gateOpen /\ r \in Roles \ fences /\ fences' = fences \cup {r}
            /\ UNCHANGED <<writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
AdmissionFails == /\ phase = "admitting" /\ fences # Roles /\ phase' = "aborted" /\ fences' = {} /\ gateOpen' = TRUE
                  /\ UNCHANGED <<writers, offlineTouched, accepted, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Stop == /\ phase = "admitting" /\ ~gateOpen /\ fences = Roles /\ phase' = "containing"
        /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
WriterStarts(r) == /\ gateOpen /\ r \in Roles /\ (~legacy \/ r \notin fences) /\ r \notin writers /\ writers' = writers \cup {r}
                   /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
                   /\ UNCHANGED <<fences, phase, offlineTouched, accepted, gateOpen, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Contain(r) == /\ phase = "containing" /\ r \in writers /\ writers' = writers \ {r}
              /\ (r = InteractiveRole => (direct # "started" /\ notification # "sending" /\ reset # "started"))
              /\ UNCHANGED <<fences, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
ContainmentFails == /\ phase = "containing" /\ writers # {} /\ phase' = "unsafe"
                    /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Offline == /\ phase = "containing" /\ fences = Roles /\ writers = {} /\ phase' = "offline" /\ offlineTouched' = TRUE
           /\ UNCHANGED <<fences, writers, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Verify == /\ phase = "offline" /\ phase' = "verifying"
          /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Accept == /\ phase = "verifying" /\ phase' = "healthy" /\ accepted' = TRUE /\ gateOpen' = TRUE
          /\ UNCHANGED <<fences, writers, offlineTouched, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Rollback == /\ phase \in {"offline", "verifying"} /\ phase' = "rollbackHealthy" /\ gateOpen' = TRUE
            /\ UNCHANGED <<fences, writers, offlineTouched, accepted, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
RollbackFails == /\ phase \in {"offline","verifying"} /\ phase' = "unsafe"
                 /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
Release == /\ phase \in {"healthy", "rollbackHealthy"} /\ fences = Roles /\ fences' = {} /\ phase' = "released"
           /\ UNCHANGED <<writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED <<nativeVars, directVars>>
\* One exact native receipt, initially accepted but not dispatched.
\* Refusal is proven before Run/queue ownership; joining the original local
\* admission clears its seen marker before received becomes visible again.
NativeClaim == /\ gateOpen /\ nativeReceipt = "received"
               /\ nativeReceipt' = "dispatching" /\ nativeSeen' = TRUE
               /\ earlyNativeClaim' = (earlyNativeClaim \/ ~gateOpen)
               /\ UNCHANGED <<rolloutVars, earlyNativeRelease, directVars>>
NativeRefuse == /\ ~gateOpen /\ nativeReceipt = "dispatching" /\ nativeReceipt' = "refused"
                /\ UNCHANGED <<rolloutVars,nativeSeen,earlyNativeRelease,earlyNativeClaim,directVars>>
NativeJoin == /\ nativeReceipt = "refused" /\ nativeReceipt' = "joined" /\ nativeSeen' = FALSE
              /\ UNCHANGED <<rolloutVars,earlyNativeRelease,earlyNativeClaim,directVars>>
NativeRequeue == /\ nativeReceipt = "joined" /\ ~nativeSeen /\ nativeReceipt' = "received"
                 /\ earlyNativeRelease' = (earlyNativeRelease \/ nativeReceipt # "joined" \/ nativeSeen)
                 /\ UNCHANGED <<rolloutVars,nativeSeen,earlyNativeClaim,directVars>>
NativeOwn == /\ gateOpen /\ nativeReceipt = "dispatching" /\ nativeReceipt' = "owned"
             /\ UNCHANGED <<rolloutVars,nativeSeen,earlyNativeRelease,earlyNativeClaim,directVars>>
\* One accepted direct Run and one notification. Start claims the existing
\* lane and start marker in a single write transaction; refusal cannot retire
\* that marker. Shutdown joins already-started work, even if the peer leaves.
DirectAccept == /\ gateOpen /\ InteractiveRole \in writers /\ direct = "absent" /\ direct' = "accepted"
                /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
                /\ UNCHANGED <<nativeVars, notification, reset, fences, writers, phase, offlineTouched, accepted, gateOpen, legacy>>
DirectStart == /\ gateOpen /\ InteractiveRole \in writers /\ direct = "accepted" /\ direct' = "started"
               /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
               /\ UNCHANGED <<nativeVars, notification, reset, fences, writers, phase, offlineTouched, accepted, gateOpen, legacy>>
DirectRefuse == /\ ~gateOpen /\ direct = "accepted" /\ direct' = "refused"
                /\ UNCHANGED <<nativeVars, notification, reset, rolloutVars>>
DirectFinish == /\ direct = "started" /\ direct' = "settled"
                /\ UNCHANGED <<nativeVars, notification, reset, rolloutVars>>
NotifyStart == /\ gateOpen /\ InteractiveRole \in writers /\ notification = "absent" /\ notification' = "sending"
               /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
               /\ UNCHANGED <<nativeVars, direct, reset, fences, writers, phase, offlineTouched, accepted, gateOpen, legacy>>
NotifyFinish == /\ notification = "sending" /\ notification' = "settled"
                /\ UNCHANGED <<nativeVars, direct, reset, rolloutVars>>
\* Native reset: admission of local containment or an exact existing Stop
\* escalation and later session mutation are distinct. A closure between
\* them permits partial disposition, never another reset. Exact local
\* cancellation identity and attachment effects are implementation tests.
ResetStart == /\ gateOpen /\ InteractiveRole \in writers /\ reset = "absent" /\ reset' = "started"
              /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
              /\ UNCHANGED <<nativeVars, direct, notification, fences, writers, phase, offlineTouched, accepted, gateOpen, legacy>>
ResetFinish == /\ gateOpen /\ reset = "started" /\ reset' = "settled"
               /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
               /\ UNCHANGED <<nativeVars, direct, notification, fences, writers, phase, offlineTouched, accepted, gateOpen, legacy>>
ResetPartial == /\ ~gateOpen /\ reset = "started" /\ reset' = "partial"
                /\ UNCHANGED <<nativeVars, direct, notification, rolloutVars>>
Next == CloseGate \/ (\E r \in Roles: Fence(r) \/ WriterStarts(r) \/ Contain(r)) \/ AdmissionFails \/ Stop \/ ContainmentFails \/ Offline \/ Verify \/ Accept \/ Rollback \/ RollbackFails \/ Release \/ NativeClaim \/ NativeRefuse \/ NativeJoin \/ NativeRequeue \/ NativeOwn \/ DirectAccept \/ DirectStart \/ DirectRefuse \/ DirectFinish \/ NotifyStart \/ NotifyFinish \/ ResetStart \/ ResetFinish \/ ResetPartial \/ (phase \in {"aborted", "unsafe", "released"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
TypeOK == /\ fences \subseteq Roles /\ writers \subseteq Roles
          /\ phase \in {"admitting", "aborted", "containing", "offline", "verifying", "healthy", "rollbackHealthy", "unsafe", "released"}
          /\ offlineTouched \in BOOLEAN /\ accepted \in BOOLEAN /\ gateOpen \in BOOLEAN /\ earlyAdmission \in BOOLEAN /\ legacy \in BOOLEAN
          /\ nativeReceipt \in {"received","dispatching","refused","joined","owned"}
          /\ nativeSeen \in BOOLEAN /\ earlyNativeRelease \in BOOLEAN /\ earlyNativeClaim \in BOOLEAN
          /\ direct \in {"absent", "accepted", "started", "refused", "settled"}
          /\ notification \in {"absent", "sending", "settled"}
          /\ reset \in {"absent", "started", "settled", "partial"}
OfflineExclusive == phase = "offline" => fences = Roles /\ writers = {}
UnsafeRetainsFence == phase = "unsafe" => fences = Roles
AcceptedOnlyAfterOffline == accepted => offlineTouched
NoAdmissionUnderGate == ~earlyAdmission
GateClosedThroughVerification == phase \in {"containing","offline","verifying","unsafe"} => ~gateOpen
NoNativeReleaseBeforeJoin == ~earlyNativeRelease
NoNativeClaimUnderGate == ~earlyNativeClaim
ReleasedNativeMarkerClear == nativeReceipt = "received" => ~nativeSeen
OfflineDirectJoined == phase = "offline" => (direct # "started" /\ notification # "sending" /\ reset # "started")
=============================================================================
