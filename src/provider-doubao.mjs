/**
 * The child-agent prompt contract for tasks delegated to Doubao.
 *
 * Doubao runs the task in its own client with its own tools, so the only thing
 * that crosses the boundary is this brief. The rules below are written as
 * prohibitions rather than hints: dsh-connect-doubao measured that a softly
 * worded contract produced 0/2 tool calls and a false "已完成" claim, while hard
 * wording produced 2/2 real calls.
 */

/** The tag a child uses when it must ask its parent, unless configured otherwise. */
export const DEFAULT_ASK_PARENT_TAG = 'ASK_PARENT';

/**
 * Wrap a task in the child-agent contract.
 *
 * @param task  the caller's standalone brief
 * @param cwd   absolute working directory the child must work in
 * @param cfg   the plugin config (for the parent-message marker)
 */
export function buildChildPrompt(task, cwd, cfg) {
  const tag = cfg?.reporting?.askParentTag || DEFAULT_ASK_PARENT_TAG;
  return [
    'You are a child agent delegated by a parent agent. Execute the task below end-to-end.',
    `Working directory: ${cwd}`,
    '',
    'Rules:',
    `1. Do all work inside ${cwd} unless the task explicitly names another path.`,
    '2. Use your own capabilities. The parent tools are not available to you, and you cannot ask the user.',
    '3. Do not stop at a plan. Read what you need, make the changes, and verify them with a real check.',
    '4. Never claim something is done without evidence from an actual tool result.',
    `5. If you must raise something to the parent, emit exactly one line: <<${tag}>> your question <</${tag}>>`,
    '   and continue with everything you can finish without an answer.',
    '6. Finish with a short report: what you did, which files you changed (absolute paths), how you verified it, and any blockers.',
    '',
    '--- TASK ---',
    task,
    '--- END TASK ---',
  ].join('\n');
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
