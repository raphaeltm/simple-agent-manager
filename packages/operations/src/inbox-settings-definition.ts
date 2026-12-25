/**
 * Inbox limits (listed under "Chat" in Admin → Settings). Definitions only, with no imports, so
 * the admin settings registry and the resolver in `inbox-settings.ts` can both depend on it.
 * Runtime settings rather than Worker vars (policy 9017df94, `.claude/rules/07`).
 */
export const DEFAULT_INBOX_REPLY_DELIVERY_WAIT_MINUTES = 2;

export const INBOX_SETTINGS = [
  {
    name: 'inbox.replyDeliveryWaitMinutes',
    defaultValue: DEFAULT_INBOX_REPLY_DELIVERY_WAIT_MINUTES,
    description:
      'Minutes a pending reply may stay out of the inbox before it returns as not yet delivered. Confirmed delivery remains with the agent until handled.',
    range: { min: 0, max: 30 },
  },
  {
    name: 'inbox.listPageSize',
    defaultValue: 25,
    description: 'Inbox items one list page returns when the app does not ask for a number.',
    range: { min: 1, max: 200 },
  },
  {
    name: 'inbox.listPageMax',
    defaultValue: 100,
    description: 'Most inbox items one list page may return, whatever the app asks for.',
    range: { min: 1, max: 200 },
  },
  {
    name: 'inbox.titleMaxChars',
    defaultValue: 200,
    description:
      'Characters of an inbox item title. Longer titles are refused when the item is filed.',
    range: { min: 40, max: 1_000 },
  },
  {
    name: 'inbox.bodyMaxChars',
    defaultValue: 4_000,
    description:
      'Characters of an inbox item body (the agent’s reason). Longer bodies are refused when filed.',
    range: { min: 200, max: 20_000 },
  },
  {
    name: 'inbox.linksMax',
    defaultValue: 20,
    description: 'Links one inbox item, or one agent response, may carry.',
    range: { min: 0, max: 100 },
  },
  {
    name: 'inbox.openItemsPerChat',
    defaultValue: 20,
    description:
      'Open inbox items one chat may have at once. Filing past it is refused, so a flooding agent cannot bury the inbox.',
    range: { min: 1, max: 500 },
  },
  {
    name: 'inbox.similarMatchesMax',
    defaultValue: 3,
    description:
      'Similar open items an agent is shown when it files an ask or a review, so it can point the person at one instead of filing a duplicate. 0 turns the check off.',
    range: { min: 0, max: 20 },
  },
  {
    name: 'inbox.similarScanMax',
    defaultValue: 50,
    description:
      'Newest open items of the project compared when an agent files, to find similar ones. Each filing reads at most this many rows.',
    range: { min: 1, max: 500 },
  },
  {
    name: 'inbox.answerMaxChars',
    defaultValue: 4_000,
    description: 'Characters of a typed inbox answer or comment.',
    range: { min: 100, max: 20_000 },
  },
  {
    name: 'inbox.conversationUpdatesMax',
    defaultValue: 100,
    description:
      'Update notes one read of an inbox item returns: the newest ones, oldest first. An agent writes one note each time it edits its item; older notes are read a page at a time.',
    range: { min: 10, max: 500 },
  },
  {
    name: 'inbox.itemFilesMax',
    defaultValue: 100,
    description:
      'Files listed and counted for one inbox item, and how many of its newest responses with links are read to find them. Past either, the count shows as a minimum and the item says older files are not listed. The inbox list reads at most this many rows for each item on a page.',
    range: { min: 10, max: 500 },
  },
  {
    name: 'inbox.updateNoteMaxChars',
    defaultValue: 300,
    description:
      'Characters of the short reason an agent may add when it edits its inbox item. Longer notes are refused.',
    range: { min: 40, max: 2_000 },
  },
  // System error items (slice E, `inbox-error-core.ts`).
  {
    name: 'inbox.automationFailureThreshold',
    defaultValue: 2,
    description:
      'Failed runs in a row that turn an automation into an inbox error item for its owner. The item closes when a run succeeds or the automation is resumed.',
    range: { min: 1, max: 20 },
  },
  {
    name: 'inbox.errorSweepBatchSize',
    defaultValue: 10,
    description:
      'Error items one step of the five-minute sweep files at most (failed tasks, automations, lost answers). Each costs a few database writes.',
    range: { min: 1, max: 50 },
  },
  {
    name: 'inbox.errorLookbackMinutes',
    defaultValue: 30,
    description:
      'How far back the sweep looks for failed tasks that have no inbox error item yet. A task that failed longer ago than this is not filed.',
    range: { min: 5, max: 1_440 },
  },
  {
    name: 'inbox.noticeRetryMinutes',
    defaultValue: 60,
    description:
      'Minutes the sweep keeps retrying an agent’s notice that an inbox item was answered, done or expired.',
    range: { min: 5, max: 1_440 },
  },
  // Questions (`request_human_input`). Defaults are the old HUMAN_INPUT_* Worker defaults
  // (`DEFAULT_HUMAN_INPUT_*`, `packages/shared/src/constants/notifications.ts`); the sweep in
  // `apps/api/src/services/inbox/sweep.ts` runs this schedule (spec section 7).
  {
    name: 'inbox.questionTimeoutMinutes',
    defaultValue: 120,
    description:
      'Minutes an agent question stays open once its notification reached the person. Then it expires and the task stops.',
    range: { min: 1, max: 1_440 },
  },
  {
    name: 'inbox.questionFirstReminderPercent',
    defaultValue: 25,
    description:
      'Point in a question’s window, as a percent, where its push notification is sent again. 0 turns this reminder off.',
    range: { min: 0, max: 99 },
  },
  {
    name: 'inbox.questionSecondReminderPercent',
    defaultValue: 75,
    description:
      'Point in a question’s window, as a percent, where its push notification is sent a last time. 0 turns this reminder off.',
    range: { min: 0, max: 99 },
  },
  {
    name: 'inbox.questionUndeliveredGraceMinutes',
    defaultValue: 120,
    description:
      'Minutes a question is kept open again, and its push resent, when it would expire but no device confirmed its notification.',
    range: { min: 1, max: 1_440 },
  },
  {
    name: 'inbox.questionMaxWaitMinutes',
    defaultValue: 1_440,
    description:
      'Most minutes a question may stay open, even when its notification never reached a device. Never shorter than the question window.',
    range: { min: 1, max: 4_320 },
  },
  // Human tasks (slice H1).
  {
    name: 'inbox.openTasksPerChat',
    defaultValue: 20,
    description:
      'Open human tasks one chat may have assigned at once. Assigning past it is refused, so one agent cannot flood a person’s list.',
    range: { min: 1, max: 200 },
  },
  {
    name: 'inbox.taskStepsMax',
    defaultValue: 20,
    description: 'Steps one human task may list.',
    range: { min: 1, max: 50 },
  },
  {
    name: 'inbox.watchersPerItemMax',
    defaultValue: 10,
    description:
      'Chats that may watch one human task (the chat that assigned it plus chats that attached to it). Each watcher is woken by the task’s changes.',
    range: { min: 1, max: 50 },
  },
  {
    name: 'inbox.taskActivityMax',
    defaultValue: 100,
    description:
      'Lifecycle rows a task view or an agent’s read of a task returns, newest kept. The view says when older rows exist.',
    range: { min: 10, max: 500 },
  },
  {
    name: 'inbox.archiveCheckinHoldHours',
    defaultValue: 168,
    description:
      'Hours SAM holds its automatic check-ins off a chat after a person archives its question, unless the person writes in that chat first. Archive tells the agent nothing, and this keeps a check-in from nudging it instead.',
    range: { min: 1, max: 2_160 },
  },
  {
    name: 'inbox.closedTaskWatchHours',
    defaultValue: 168,
    description:
      'Hours a finished, archived or cancelled task keeps waking the chats watching it (so a reopen still reaches them); after that their watch ends and frees its place.',
    range: { min: 1, max: 2_160 },
  },
  {
    name: 'inbox.sweepBatchSize',
    defaultValue: 10,
    description:
      'Inbox items each step of the five-minute sweep handles at most (question reminders, expiries, notice retries). Each costs a write and a notice.',
    range: { min: 1, max: 50 },
  },
] as const;

export type InboxSettingName = (typeof INBOX_SETTINGS)[number]['name'];
