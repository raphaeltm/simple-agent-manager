# Bound existing toast content to the viewport

## Evidence

Discovered while auditing the independent timer-unmount fix (task
2026-11-10-project-accounts-section-toast-timer-leak). Original shared Toast
markup/classes already show both defects; lifecycle cleanup changes neither.

Real ToastProvider/ToastContainer, Playwright mobile375x667 and desktop1280x800,
both sam and sam-light themes, seven scenarios (28 screenshots):

- Long unbroken URL: mobile toast x=-41..359; text clientWidth398 versus
  scrollWidth2671. Desktop x864..1264 still has text scrollWidth2671.
- 30 simultaneous toasts: last toast y1582..1628 at both viewport sizes;
  18 mobile / 16 desktop toasts are offscreen with no notification scroller.
- Timer lifecycle behavior passed all four viewport/theme combinations.
  No XSS or browser console errors observed.

Local screenshots currently apps/web/.tmp/playwright-screenshots/toast-lifecycle-before/;
durable screenshot links will be posted with the timer fix PR audit evidence.
The coordinator requested this remain separate to unblock deploys promptly.

## Proposed small fix

Constrain container width/height to viewport margins, enable vertical scrolling,
and allow text flex items to shrink/wrap long unbroken tokens. Preserve current
visual design, keyboard dismissal and access to every stacked notification.

## Acceptance

- [ ] Real-browser regression fails on original geometry and passes after bounds fix.
- [ ] Long URL/message and30 notifications fit/reachability verified at375x667 and1280x800, both themes.
- [ ] Last toast scrolls into view and can be keyboard dismissed.
- [ ] Default/error/custom/manual/persistent timing still passes.
- [ ] UI review, screenshots and normal staging verification completed.
