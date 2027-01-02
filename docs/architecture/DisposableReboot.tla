---- MODULE DisposableReboot ----
EXTENDS Naturals, FiniteSets
VARIABLES claim, pc, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired,
          evidence, observedBoot
vars == <<claim, pc, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired, evidence, observedBoot>>
Callers == {1, 2}
Init == /\ claim = 0 /\ pc = [i \in Callers |-> "new"]
        /\ admitted = FALSE /\ identity = "test" /\ sent = 0
        /\ outcome = "none" /\ boot = "none" /\ heartbeat = FALSE
        /\ recovered = FALSE /\ expired = FALSE
        /\ evidence = "none" /\ observedBoot = "none"
Claim(i) == /\ pc[i] = "new"
            /\ pc' = [pc EXCEPT ![i] = IF claim = 0 /\ ~admitted /\ identity = "test"
                                     THEN "claimed" ELSE "done"]
            /\ claim' = IF claim = 0 /\ ~admitted /\ identity = "test" THEN i ELSE claim
            /\ UNCHANGED <<admitted, identity, sent, outcome, boot, heartbeat, recovered, expired, evidence, observedBoot>>
Admit == /\ ~admitted /\ claim = 0 /\ admitted' = TRUE
         /\ UNCHANGED <<claim, pc, identity, sent, outcome, boot, heartbeat, recovered, expired, evidence, observedBoot>>
Replace == /\ identity = "test" /\ identity' = "foreign"
           /\ UNCHANGED <<claim, pc, admitted, sent, outcome, boot, heartbeat, recovered, expired, evidence, observedBoot>>
Send(i) == /\ pc[i] = "claimed" /\ identity = "test" /\ ~expired
           /\ pc' = [pc EXCEPT ![i] = "sent"] /\ sent' = sent + 1 /\ outcome' = "dispatched"
           /\ UNCHANGED <<claim, admitted, identity, boot, heartbeat, recovered, expired, evidence, observedBoot>>
Interrupt(i) == /\ pc[i] \in {"claimed", "sent"}
                /\ pc' = [pc EXCEPT ![i] = "done"]
                /\ UNCHANGED <<claim, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired, evidence, observedBoot>>
BeginOperation == /\ outcome = "dispatched" /\ outcome' = "pending"
                  /\ UNCHANGED <<claim, pc, admitted, identity, sent, boot, heartbeat, recovered, expired, evidence, observedBoot>>
UnrelatedBoot == /\ outcome \in {"none", "dispatched"} /\ boot = "none" /\ boot' = "beforeOperation"
                 /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, heartbeat, recovered, expired, evidence, observedBoot>>
Provider == /\ outcome = "pending" /\ outcome' \in {"complete", "failed"}
            /\ UNCHANGED <<claim, pc, admitted, identity, sent, boot, heartbeat, recovered, expired, evidence, observedBoot>>
Boot == /\ outcome = "complete" /\ boot # "afterOperation" /\ boot' = "afterOperation"
        /\ heartbeat' = FALSE
        /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, recovered, expired, evidence, observedBoot>>
Heartbeat == /\ outcome = "complete" /\ ~heartbeat /\ heartbeat' = TRUE
             /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, boot, recovered, expired, evidence, observedBoot>>
ObserveCached == /\ outcome = "complete" /\ evidence = "none" /\ ~recovered
                 /\ evidence' = "cached" /\ observedBoot' = "afterOperation"
                 /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired>>
ObserveLive == /\ outcome = "complete" /\ ~recovered
               /\ (evidence # "live" \/ observedBoot # boot)
               /\ evidence' = "live" /\ observedBoot' = boot
               /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired>>
Recover == /\ outcome = "complete" /\ observedBoot = "afterOperation" /\ evidence = "live" /\ heartbeat /\ identity = "test"
           /\ ~expired /\ ~recovered /\ recovered' = TRUE
           /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, boot, heartbeat, expired, evidence, observedBoot>>
Timeout == /\ ~expired /\ expired' = TRUE
           /\ pc' = [i \in Callers |-> "done"]
           /\ UNCHANGED <<claim, admitted, identity, sent, outcome, boot, heartbeat, recovered, evidence, observedBoot>>
Done == /\ expired /\ UNCHANGED vars
Next == (\E i \in Callers : Claim(i) \/ Send(i) \/ Interrupt(i))
        \/ Admit \/ Replace \/ BeginOperation \/ UnrelatedBoot \/ Provider \/ Boot \/ Heartbeat \/ ObserveCached \/ ObserveLive \/ Recover \/ Timeout \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Timeout)
AtMostOnce == sent <= 1
NoSharing == sent > 0 => ~admitted
RecoveryEvidence == recovered => sent = 1 /\ outcome = "complete" /\ boot = "afterOperation" /\ heartbeat
BoundedExit == <>expired
====
