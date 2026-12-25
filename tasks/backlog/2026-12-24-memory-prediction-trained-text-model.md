# Memory prediction: add the trained text model to shadow mode

## Problem

Shadow mode (`tasks/archive/2026-12-24-memory-prediction-shadow-mode.md`) records two predictors at
dispatch: `rules-v1` and `project-history-v1`. The offline study also measured a text model
(TF-IDF plus logistic regression). On December's tasks, at 80% confidence, it under-requested 8% of
the time against 10% for the rules. That is one month of one project, so it needs the same live test
as the other two before anyone relies on it.

It was left out of the first version because the model needs an artifact store, an upload path and an
exact port of the tokenizer, and the other two predictors are useful without it.

## Constraints

- **Trained weights must never be committed.** This repository is public and the vocabulary comes
  from private task prompts. The artifact is loaded from storage such as R2 and uploaded by an admin.
  Tests use a small synthetic model.
- Still shadow only, and still one D1 write per dispatch. No artifact, an unreadable one or one of an
  unknown version means no prediction from this predictor and nothing else.
- The artifact is read at most once per isolate and version, inside the existing deadline
  (`operations.memoryPredictionTimeoutMs`).

## Context

- Interface: `MemoryPredictor` in `apps/api/src/services/memory-prediction/predictors.ts`. `predict()`
  may be async and returns `null` for "no prediction". It needs the project ID and agent type added to
  `MemoryPredictionInput`, and access to the artifact.
- Reference: SAM Library, `/research/memory-predictor/` (notebook file
  `01MAJYRRNMX0RJJWC7HDZM9BJP` and `policy_sim.py`).
- The reference cleans the text first (ULIDs, UUIDs, URLs and digits are replaced), then uses
  `TfidfVectorizer(ngram_range=(1, 2), min_df=3, max_features=50000, sublinear_tf=True)`, a one-hot of
  project, agent type and subtask flag, and `LogisticRegression(C=2, class_weight="balanced")`.

## Checklist

- [ ] Export script: writes vocabulary, IDF, one-hot categories, coefficients, intercepts, classes and
      a version to one file. It refuses to write inside the repository.
- [ ] TypeScript port that matches the reference exactly: the same text cleaning, lowercase, token pattern `(?u)\b\w\w+\b`
      (JavaScript's `\w` is ASCII only, so it needs Unicode classes), 1-2 grams, `1 + ln(tf)`, IDF, L2
      norm, softmax.
- [ ] Parity test: a synthetic model fitted by scikit-learn, with expected probabilities for prompts
      that include non-ASCII text, empty text and unknown words.
- [ ] Artifact storage and a superadmin upload with size and shape checks, with a control in the app.
- [ ] `text-model-v1` predictor, added to `MEMORY_PREDICTORS`. Put the artifact version in the
      predictor ID, so the scorecard never mixes two models.
- [ ] Decide what to do about a text model whose training window overlaps the scored window.
- [ ] Predictors run one after another under one deadline, and the insert comes last. A slow model load
      would drop the other two rows as well: give this predictor its own shorter limit, or load the
      model outside the dispatch.
- [ ] Document it in the admin settings guide.

## Acceptance criteria

- [ ] With no artifact, a dispatch records exactly the rows it records today.
- [ ] With the synthetic artifact, a dispatch through the real TaskRunner records a `text-model-v1` row
      that matches scikit-learn to 1e-6.
- [ ] No weights or vocabulary from real tasks are in the repository.
