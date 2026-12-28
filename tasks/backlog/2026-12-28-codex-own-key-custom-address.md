# Codex with an own key at a custom address cannot reach its model

## Problem

Codex on a person's own API key at a custom address (`openai-passthrough`) calls `POST /responses`
(`codexProxyProviderWireAPI` in `packages/vm-agent/internal/acp/codex_config.go`). SAM's own-key routes
serve only `POST /:wstoken/openai/v1/chat/completions` for OpenAI-style keys
(`apps/api/src/routes/ai-proxy-passthrough.ts`), so the model call gets a 404 and the chat has no answer.

## Context

Found by reading the code during `tasks/archive/2026-12-28-own-signin-local-route.md` (idea
01MAYMPHX1TR4Q8R9SYY7594ZK). Older than that change. The VM agent's listener already forwards the call, so
only the API needs work.

## Acceptance Criteria

- [ ] Reproduced through the real route before the fix
- [ ] The own-key routes serve `/openai/v1/responses`, streamed, with the usage accounting the other own-key routes have
- [ ] A custom address that offers only chat completions gives a clear message instead of a 404
- [ ] Codex chats of one workspace share `config.toml`: a chat on another key never calls this chat's custom
      address (each process already gets its own address in `CODEX_CONFIG`; test it for this use)
- [ ] The own-key cleanup in `tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md` is done first or here
- [ ] A Codex chat on an own key at a custom address answers with a tool call on staging
