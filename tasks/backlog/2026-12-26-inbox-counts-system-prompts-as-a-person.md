# Inbox items count a prompt from SAM as an answer from the person

## Problem

`humanMessageSince` (`packages/project-data/src/do/question-asks.ts`) decides whether a person wrote in the chat after an inbox item was archived. It counts every `user` message, but SAM delivers its own prompts (recovery prompts, agent messages, project events, the question about going to sleep) with that role too. An item can therefore look answered when nobody wrote.

## Context

Found by the review of PR #3288 (`tasks/archive/2026-12-26-sleep-asks-the-agent.md`). It existed before that PR.

## Acceptance Criteria

- [ ] Only messages a person sent count, decided from the stored sender, not from the text
- [ ] A test delivers a system prompt after the item was archived and shows the item is not treated as answered
- [ ] A control shows that a person's message still is
