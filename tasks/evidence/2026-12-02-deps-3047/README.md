# Mermaid 12.4 local browser evidence

Original PR #3047, source head 694adda948804bcd1e79df29f30da01e898f37b2. Screenshots use real SAM components and mocked chat/library data, plus actual public docs/blog pages. Captured at desktop1280x800 and mobile375x667 (some at device scale2).

All22 screenshots were visually reviewed by local ui-ux-specialist; no new Mermaid rendering regression found. See manifest.json for routes and evidence. Local validation:83unit tests,18Mermaid/security web browser cases and10WWW browser cases passed; shared/UI/ACP/terminal and both production builds passed.

Two additional plain-Markdown task-list tests failed waiting for a selector; their fixture has no Mermaid, unchanged renderer/dependencies suggest independence (inference; no baseline browser rerun). Docs page overflow remains identical after removing every diagram, caused by unchanged long code-example spans. Diagram containers fit; the dense docs overview diagram has identical viewBox with12.3 and12.4. These incidental findings are tracked separately and do not claim new Mermaid behavior.

Runtime staging is still required and blocked on the existing shared setup/waiver. This evidence branch is not an implementation PR or merge clearance. No runtime/evidence merge is used to clear the queue.
