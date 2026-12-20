"use strict";

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

// Input is the existing Host-built text-only argv. The prompt is a separate
// positional value and must never be interpreted as a CLI option.
function sessionArgs(base, sessionId = null) {
  if (!Array.isArray(base) || base[0] !== "exec" || typeof base.at(-1) !== "string")
    throw new Error("SESSION_TEXT_LAUNCH_REQUIRED");
  const options = base.slice(1, -1);
  const hasPair = (flag, value) => options.some((item, i) => item === flag && options[i + 1] === value);
  if (options.filter(v => v === "--ephemeral").length !== 1
      || !["--ignore-user-config", "--ignore-rules", "--json"].every(v => options.includes(v))
      || !hasPair("-s", "read-only") || !hasPair("-c", 'approval_policy="never"')
      || !hasPair("-c", "features.shell_tool=false") || !hasPair("-c", "features.code_mode_host=false")
      || options.some(v => ["--last", "--all", "resume", "--approve-for-me", "--"].includes(v) || v.startsWith("--dangerously-")))
    throw new Error("SESSION_TEXT_LAUNCH_REQUIRED");
  if (sessionId !== null && (typeof sessionId !== "string" || !uuid.test(sessionId)))
    throw new Error("SESSION_EXACT_ID_REQUIRED");
  const args = ["exec", ...options.filter(v => v !== "--ephemeral")];
  if (sessionId !== null) args.push("resume", sessionId);
  return [...args, "--", base.at(-1)];
}

module.exports = { sessionArgs };
