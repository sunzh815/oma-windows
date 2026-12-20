"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {boundCandidate} = require("./agy-acp-read-advertisement");

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const prefix = /^([IE])(\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{6})\s+(\d+) ([a-z_]+\.go:\d+)\] ([^\r\n]*)$/;
const transport = "generating and executing: transport error (ResourceExhausted, HTTP 429): ";
const quota = "Individual quota reached.";

function regular(file, limit) {
  assert.equal(fs.realpathSync(file), file);
  const st = fs.lstatSync(file, {bigint:true});
  assert.ok(st.isFile() && st.nlink === 1n && st.size > 0n && st.size <= BigInt(limit));
  const fd = fs.openSync(file, "r");
  try {
    const unchanged = () => {
      const now = fs.fstatSync(fd, {bigint:true});
      assert.ok(now.isFile() && now.dev === st.dev && now.ino === st.ino && now.nlink === 1n &&
        now.size === st.size && now.mtimeNs === st.mtimeNs && now.ctimeNs === st.ctimeNs);
    };
    unchanged();
    const data = fs.readFileSync(fd, "utf8");
    unchanged();
    return data;
  } finally { fs.closeSync(fd); }
}

function boundRun(dir, expected) {
  const {c, s, agent, fixture} = boundCandidate(dir);
  assert.equal(c.runId, expected.runId); assert.equal(c.taskId, expected.taskId);
  assert.equal(c.taskId, "read-" + fixture.id);
  assert.ok(s.mode === "workspace-candidate" && s.workspaceHookRequested === true && s.stage === "PROMPT" && s.status === "DIAGNOSTIC_FAILED");
  const life = regular(path.join(dir, "host-lifecycle.jsonl"), 64 * 1024).trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(life.every(row => row.runId === c.runId && row.taskId === c.taskId && row.contractSha === hash(JSON.stringify(c))));
  const closed = life.filter(row => row.event === "CHILD_CLOSE" && row.pid === agent.pid);
  const clean = life.filter(row => row.event === "CLEANUP_COMPLETE" && row.complete === true);
  assert.ok(closed.length === 1 && clean.length === 1);
  const timeline = s.readDiscoveryTimeline, created = Date.parse(agent.creationDate);
  const [sessionSent, sessionReceived, sent, returned] =
    ["sessionNewSent","sessionNewReceived","promptSent","promptReturned"].map(key => Date.parse(timeline[key].at));
  assert.ok(created <= sessionSent && sessionSent <= sessionReceived && sessionReceived <= sent &&
    sent <= returned && returned <= closed[0].utc && closed[0].utc <= clean[0].utc && returned - created <= 90000);
  return {id:s.advertisementSessionId, pid:agent.pid, created, sessionSent, sessionReceived, sent, returned};
}

function delaySeconds(message) {
  const match = /\bResets in (?:(\d{1,3})h)?(?:(\d{1,2})m)?(?:(\d{1,2})s)?\.$/.exec(message);
  if (!match || !match.slice(1).some(Boolean)) return;
  const [h, m, s] = match.slice(1).map(v => Number(v || 0));
  if (m < 60 && s < 60) return h * 3600 + m * 60 + s;
}

function parseQuotaLog(contents, run) {
  const records = contents.split(/\r?\n/);
  const year = new Date(run.sent).getFullYear();
  // glog uses local wall time, a four-digit month/day and a goroutine id (not a PID).
  const parsed = records.map(line => {
    const m = prefix.exec(line);
    if (!m) return null;
    const dates = [year-1, year, year+1].map(y => new Date(y, Number(m[2])-1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7].slice(0,3))));
    const valid = dates.filter(d => d.getMonth()+1 === Number(m[2]) && d.getDate() === Number(m[3]) &&
      d.getHours() === Number(m[4]) && d.getMinutes() === Number(m[5]) && d.getSeconds() === Number(m[6]) &&
      d.getTime() >= run.created && d.getTime() + Number(m[7].slice(3)) / 1000 <= run.returned);
    if (valid.length !== 1) return null;
    return {at:valid[0].getTime() + Number(m[7].slice(3)) / 1000, level:m[1], thread:m[8], src:m[9], body:m[10]};
  });
  const created = parsed.filter(r => r?.src === "server.go:1255" && r.level === "I" && r.body.startsWith("Created conversation "));
  const prompts = parsed.filter(r => r?.src === "server.go:230" && r.level === "I" && r.body === "ACP Request received: session/prompt");
  const messages = parsed.filter(r => r?.src === "server.go:1887" && r.level === "I" && r.body.startsWith("Sending user message to conversation "));
  if (created.length !== 1 || prompts.length !== 1 || messages.length !== 1) return null;
  const [a] = created, [b] = prompts, [c] = messages;
  if (!a.body.startsWith("Created conversation " + run.id + " (") || !c.body.startsWith("Sending user message to conversation " + run.id + " (") ||
    a.at < run.sessionSent || a.at > run.sessionReceived || b.at < run.sent || c.at < b.at || b.thread !== c.thread ||
    parsed.indexOf(a) >= parsed.indexOf(b) || parsed.indexOf(b) >= parsed.indexOf(c)) return null;
  const signals = [];
  const authority = "agent executor error: " + transport;
  for (const r of parsed.slice(parsed.indexOf(c) + 1)) {
    if (r?.level !== "E" || r.src !== "errorreport.go:282" || r.at < c.at || !r.body.startsWith(authority + quota)) continue;
    // Only the executor record is authoritative. AGY may also log an unwrapped
    // duplicate transport error, sometimes after Host has received the terminal.
    const parts = r.body.substring(authority.length).split(": RESOURCE_EXHAUSTED (code 429): ");
    if (parts.length !== 2 || parts[0] !== parts[1]) continue;
    const signal = {status:"AGY_RATE_LIMITED", at:new Date(r.at).toISOString(), source:"AGY_CLI_RPC_ERROR",
      httpStatus:429, rpcCode:"RESOURCE_EXHAUSTED"};
    const reset = delaySeconds(parts[0]);
    if (reset !== undefined) signal.resetAfterSeconds = reset;
    signals.push(signal);
  }
  return signals.length === 1 ? signals[0] : null;
}

function diagnoseProviderRateLimit(dir, expected) {
  try {
    const run = boundRun(dir, expected);
    const base = path.resolve(process.env.USERPROFILE, ".gemini/antigravity-cli/log");
    assert.equal(fs.realpathSync(base), base);
    const files = fs.readdirSync(base).filter(name => {
      const m = /^acp-server-(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)-(\d+)\.log$/.exec(name);
      if (!m || m[7] !== String(run.pid)) return false;
      const start = new Date(Number(m[1]), Number(m[2])-1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
      return start + 999 >= run.created && start <= run.sessionReceived;
    });
    if (files.length !== 1) return null;
    return parseQuotaLog(regular(path.join(base,files[0]), 1024 * 1024), run);
  } catch { return null; }
}

module.exports = {diagnoseProviderRateLimit, parseQuotaLog};
