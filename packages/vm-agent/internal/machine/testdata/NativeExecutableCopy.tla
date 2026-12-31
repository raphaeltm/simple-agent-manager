---------------------- MODULE NativeExecutableCopy ----------------------
EXTENDS Naturals, FiniteSets
CONSTANT HoldThroughBind
Launches == {"slotA", "slotB", "warmA", "warmB"}
Groups == {"slot", "warm"}
Group(i) == IF i \in {"warmA", "warmB"} THEN "warm" ELSE "slot"
VARIABLES stage, owner, copyPath, labelled, selected, goodBind, updated
vars == <<stage, owner, copyPath, labelled, selected, goodBind, updated>>
Init == /\ stage = [i \in Launches |-> "ready"]
        /\ owner = [g \in Groups |-> "none"] /\ copyPath = [g \in Groups |-> "none"]
        /\ labelled = [i \in Launches |-> FALSE]
        /\ selected = [i \in Launches |-> "none"]
        /\ goodBind = [i \in Launches |-> TRUE] /\ updated = FALSE
Prepare(i) == /\ stage[i] = "ready" /\ owner[Group(i)] = "none"
              /\ stage' = [stage EXCEPT ![i] = "prepared"]
              /\ copyPath' = [copyPath EXCEPT ![Group(i)] = i]
              /\ owner' = [owner EXCEPT ![Group(i)] = IF HoldThroughBind THEN i ELSE "none"]
              /\ UNCHANGED <<labelled, selected, goodBind, updated>>
Relabel(i) == /\ stage[i] = "prepared"
              /\ stage' = [stage EXCEPT ![i] = "labelled"]
              /\ selected' = [selected EXCEPT ![i] = copyPath[Group(i)]]
              /\ labelled' = [labelled EXCEPT ![copyPath[Group(i)]] = TRUE]
              /\ UNCHANGED <<owner, copyPath, goodBind, updated>>
Bind(i) == /\ stage[i] = "labelled"
           /\ stage' = [stage EXCEPT ![i] = "done"]
           /\ goodBind' = [goodBind EXCEPT ![i] =
                 (labelled[copyPath[Group(i)]] /\ selected[i] = copyPath[Group(i)])]
           /\ owner' = [owner EXCEPT ![Group(i)] = "none"]
           /\ UNCHANGED <<copyPath, labelled, selected, updated>>
Update == /\ owner["slot"] = "none" /\ ~updated /\ updated' = TRUE
          /\ UNCHANGED <<stage, owner, copyPath, labelled, selected, goodBind>>
Done == \A i \in Launches: stage[i] = "done"
Next == (\E i \in Launches: Prepare(i) \/ Relabel(i) \/ Bind(i))
        \/ Update \/ (Done /\ UNCHANGED vars)
SafeBind == \A i \in Launches: goodBind[i]
Complete == <>Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
=============================================================================
