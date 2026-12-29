---- MODULE FinishedSave ----
EXTENDS Integers, FiniteSets
VARIABLES row, revision, safe, selected, claimed, removed, kept, objects,
          inspected, purged, actorDone, needed, queue, crashed
vars == <<row, revision, safe, selected, claimed, removed, kept, objects,
          inspected, purged, actorDone, needed, queue, crashed>>
Init == /\ row = TRUE /\ revision = 0 /\ safe = TRUE
        /\ selected = -1 /\ claimed = -1 /\ removed = -1
        /\ kept = FALSE /\ objects = {0, 1}
        /\ inspected = FALSE /\ purged = FALSE /\ actorDone = FALSE /\ needed = {}
        /\ queue = {} /\ crashed = FALSE
Select == /\ ~inspected /\ inspected' = TRUE
          /\ selected' = IF row /\ safe THEN revision ELSE -1
          /\ UNCHANGED <<row, revision, safe, claimed, removed, kept, objects, purged, actorDone, needed, queue, crashed>>
Claim == /\ selected >= 0 /\ claimed = -1 /\ row /\ safe
         /\ selected = revision /\ claimed' = revision
         /\ UNCHANGED <<row, revision, safe, selected, removed, kept, objects, inspected, purged, actorDone, needed, queue, crashed>>
Delete == /\ claimed >= 0 /\ removed = -1 /\ row /\ safe
          /\ claimed = revision /\ row' = FALSE /\ removed' = revision
          /\ queue' = {revision}
          /\ UNCHANGED <<revision, safe, selected, claimed, kept, objects, inspected, purged, actorDone, needed, crashed>>
Purge == /\ removed \in queue /\ ~purged /\ purged' = TRUE
         /\ objects' = IF kept THEN objects ELSE objects \ {removed}
         /\ UNCHANGED <<row, revision, safe, selected, claimed, removed, kept, inspected, actorDone, needed, queue, crashed>>
Release == /\ removed \in queue /\ purged /\ queue' = {}
           /\ UNCHANGED <<row, revision, safe, selected, claimed, removed, kept, objects, inspected, purged, actorDone, needed, crashed>>
Wake == /\ ~actorDone /\ row /\ actorDone' = TRUE /\ safe' = FALSE /\ needed' = {revision}
        /\ UNCHANGED <<row, revision, selected, claimed, removed, kept, objects, inspected, purged, queue, crashed>>
Capture == /\ ~actorDone /\ actorDone' = TRUE /\ row' = TRUE
           /\ revision' = 1 /\ safe' = FALSE /\ needed' = {1}
           /\ UNCHANGED <<selected, claimed, removed, kept, objects, inspected, purged, queue, crashed>>
Keep == /\ ~actorDone /\ actorDone' = TRUE /\ row /\ kept' = TRUE
        /\ UNCHANGED <<row, revision, safe, selected, claimed, removed, objects, inspected, purged, needed, queue, crashed>>
Crash == /\ ~crashed /\ crashed' = TRUE
         /\ selected' = -1 /\ claimed' = -1 /\ inspected' = FALSE
         /\ UNCHANGED <<row, revision, safe, removed, kept, objects, purged, actorDone, needed, queue>>
Done == /\ inspected /\ UNCHANGED vars
Next == Select \/ Claim \/ Delete \/ Purge \/ Release \/ Wake \/ Capture \/ Keep \/ Crash \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Purge) /\ WF_vars(Release)
LiveSaveSurvives == needed \subseteq objects
KeptSaveSurvives == kept => 0 \in objects
CleanupTracked == (removed >= 0 /\ removed \in objects /\ ~kept) => removed \in queue
CleanupCompletes == [](removed >= 0 => <>(queue = {} /\ (kept \/ removed \notin objects)))
====
