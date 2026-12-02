/**
 * The child-agent prompt contract for tasks delegated to Doubao.
 *
 * Doubao runs the task in its own client with its own tools, so the only thing
 * that crosses the boundary is this brief.
 *
 * SCOPE RULE — what may appear in this fixed text:
 * only transport- and context-level facts the child cannot discover on its own,
 * plus the machine-readable protocol this server actually parses. It must NOT
 * prescribe how the task is carried out or what the reply should contain: format,
 * length, headings, whether to modify files, and what to report all belong to the
 * caller's task text. Earlier versions hard-coded "make the changes and verify
 * them" and "finish with a short report: ... which files you changed", which
 * actively fought read-only tasks and dictated reply shape for every caller.
 *
 * Wording note: the remaining prohibitions are deliberate. Measured on
 * dsh-connect-doubao, a softly worded contract produced 0/2 tool calls and a
 * false "已完成" claim, while hard wording produced 2/2 real calls.
 */

/** The tag a child uses when it must ask its parent, unless configured otherwise. */
export const DEFAULT_ASK_PARENT_TAG = 'ASK_PARENT';

/**
 * Task delimiters, exported so a caller or test can detect a task body that would
 * break the framing by containing one of them.
 */
export const TASK_OPEN = '--- TASK ---';
export const TASK_CLOSE = '--- END TASK ---';

/**
 * Wrap a task in the child-agent contract.
 *
 * @param task          the caller's standalone brief (carries every task-level
 *                      instruction: scope, constraints, and the expected reply)
 * @param cwd           absolute working directory the child must work in
 * @param cfg           the plugin config (for the parent-message marker)
 * @param isContinuation true when resuming an existing conversation, where the
 *                      child already knows the contract and its own history
 */
export function buildChildPrompt(task, cwd, cfg, isContinuation = false) {
  const tag = cfg?.reporting?.askParentTag || DEFAULT_ASK_PARENT_TAG;
  const ask = `<<${tag}>> your question <</${tag}>>`;

  // A continuation reopens the child's own conversation, so restating the identity
  // block is both redundant and misleading: it reads as "a new task arrived" and
  // invites the child to redo work it already finished.
  const header = isContinuation
    ? ['Continue the work you already did in this conversation.']
    : ['You are a child agent delegated by a parent agent. Execute the task below end-to-end.'];

  const rules = [
    // 1. Scope. Stated WITHOUT prescribing any change: the caller's task decides
    //    whether this is a read-only analysis or a write job.
    `1. Keep all work inside "${cwd}" unless the task explicitly names another path.`,
    // 2. Context boundary: what is and is not reachable from inside the child.
    '2. The parent agent tools are not available to you, and you cannot ask the user directly.',
    // 3. Integrity: the parent treats this reply as the record of what happened.
    '3. Never claim something is done without evidence from an actual tool result.',
    // 4. Machine protocol: this server parses exactly this marker, and nothing else
    //    here describes what to do or what to write.
    `4. If you must raise something to the parent, emit exactly one line: ${ask}`,
    '   and continue with everything you can finish without an answer.',
  ];

  const lines = [
    ...header,
    // Quote the path so a Windows path with spaces or shell metacharacters is
    // unambiguous.
    `Working directory: "${cwd}"`,
    '',
    'Rules:',
    ...rules,
    '',
    TASK_OPEN,
    task,
    TASK_CLOSE,
  ];
  return lines.join('\n');
}

/** Escape a configured tag so it is matched literally, not as a regex. */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find the question a child raised to its parent, if any.
 *
 * The marker is a prompt instruction, not a format the client enforces: a child
 * may wrap it in prose, pad the tags with spaces, or change their case. A strict
 * literal match would miss real questions and leave the parent waiting on a child
 * that is already blocked, so the match is deliberately loose.
 *
 * @param text the child's reply
 * @param tag  the marker name the child was told to use
 * @returns {{ question: string, marker: string } | null} null when the reply
 *          holds no tag, an unterminated tag, or an empty question.
 */
export function extractParentQuestion(text, tag = DEFAULT_ASK_PARENT_TAG) {
  if (typeof text !== 'string' || !text) return null;
  const name = escapeRegExp(String(tag ?? '').trim() || DEFAULT_ASK_PARENT_TAG);
  // The backreference under the `i` flag also lets the closing tag differ in case
  // from the opening one, which is what a model that half-remembers the contract
  // actually emits.
  // `[\s\S]*?` is lazy so the FIRST marker wins: a child that restates the
  // contract in its report must not have the example swallow the real question.
  const match = text.match(new RegExp(`<<\\s*(${name})\\s*>>([\\s\\S]*?)<<\\/\\s*\\1\\s*>>`, 'i'));
  if (!match) return null;
  const question = match[2].trim();
  // An empty marker means the child printed an example, not that it is blocked.
  if (!question) return null;
  // The marker is the reply's own text, padding included, so a caller can strip
  // exactly that span out of the reply instead of re-deriving it from the tags.
  return { question, marker: match[0] };
}
