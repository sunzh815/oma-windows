"use strict";

const fs=require("node:fs");
const {createHash} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const {denyRequestReceipt,verifyWorkspaceHook,workspaceCallDigest}=require("../../../../scripts/agy-acp-task-hook");
function boundHookDenial(spec,call){
  if(!spec || !call || !verifyWorkspaceHook(spec))return false;
  try{
    const expected=denyRequestReceipt(call,spec.serverName);
    if(expected.requestedName==="OTHER")return false;
    const rows=fs.readFileSync(spec.auditPath,"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
    return rows.some(r=>r.event==="pretool"&&r.policyHash===spec.policyHash&&r.allowed===false&&r.reason===expected.reason
      &&r.requestedName===expected.requestedName&&r.requestArgsSha256===expected.requestArgsSha256);
  }catch{return false;}
}
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const hash = value => createHash("sha256").update(value).digest("hex");
const hookCodes = new Set(["HOOK_VALIDATION_FAILED","INVALID_TOOL_ENVELOPE","WORKSPACE_STATE_UNVERIFIED",
  "OPERATION_NOT_GRANTED","ARGUMENTS_OUTSIDE_CONTRACT","WRITE_PATH_NOT_GRANTED","EXPECTED_HASH_MISMATCH",
  "PRIOR_READ_UNVERIFIED","INVALID_WRITE_ARGUMENTS","WRITE_SIZE_LIMIT","INVALID_WRITE_UTF8","WRITE_STATE_UNVERIFIED"]);
const isHookPolicyCode = value => hookCodes.has(value);

// ACP tool content is produced by tools as well as by the CLI. Keep a
// structural description; free text and tool arguments never enter this receipt.
function outputShape(update) {
  const present = Object.hasOwn(update, "rawOutput");
  const raw = update.rawOutput;
  const text = [raw,raw?.error,raw?.message,raw?.error?.message,
    ...(Array.isArray(update.content)?update.content.slice(0,16).map(v=>v?.content?.text):[])]
    .filter(v=>typeof v==="string").map(v=>v.slice(0,4096)).join("\n");
  const hints = [
    ["PARAMETER_VALIDATION", /invalid (?:params|parameter|argument|input)|missing required|required (?:field|parameter)|cannot be empty|must (?:be non.?empty|not be empty)/i],
    ["PERMISSION_DENIAL", /permission denied|denied (?:by|permission)|not allowed/i],
    ["TOOL_UNAVAILABLE", /unknown tool|tool not found|unavailable tool/i]
  ];
  return {
    hasArgs:Object.hasOwn(update,"args"), hasRawInput:Object.hasOwn(update,"rawInput"),
    inputCopiesMatch:Object.hasOwn(update,"args") && Object.hasOwn(update,"rawInput") ?
      isDeepStrictEqual(update.args,update.rawInput) : null,
    rawOutput: !present ? "absent" : raw === null ? "null" : Array.isArray(raw) ? "array" : typeof raw,
    contentCount: Array.isArray(update.content) ? update.content.length : null,
    hasText: Array.isArray(update.content) && update.content.some(v => v?.content?.type === "text"),
    hasErrorField: !!raw && typeof raw === "object" && Object.hasOwn(raw, "error"),
    reportedHints:hints.filter(([,pattern])=>pattern.test(text)).map(([name])=>name)
  };
}

function brokerReply(update) {
  const decode = value => {
    if (typeof value !== "string" || value.length > 4096) return value;
    try { return JSON.parse(value); } catch { return null; }
  };
  const candidates = [update.rawOutput, ...(Array.isArray(update.content) ? update.content
    .filter(part => part?.type === "content" && part.content?.type === "text").map(part => part.content.text) : [])];
  const receipts = candidates.map(decode).filter(v => v?.ok === false && uuid.test(v.auditId)
    && /^[A-Z][A-Z0-9_]{0,80}$/.test(v.code));
  return receipts.length && receipts.every(v => v.auditId === receipts[0].auditId && v.code === receipts[0].code) ? receipts[0] : null;
}

function toolFailureReceipt(update, previous, getEvidence) {
  const failed = update.status === "failed";
  const reply = (failed || update.status === "completed") && brokerReply(update);
  if (!failed && !reply) return null;
  const evidence=getEvidence();
  const validId = typeof update.toolCallId === "string" && update.toolCallId.length > 0 && update.toolCallId.length <= 256;
  const callRef = validId ? hash(update.toolCallId).slice(0,24) : null;
  const receipt = {source:"UNKNOWN", scope:"tool_call", callRef, receiptId:null, stage:evidence.stage,
    firstFrame:!previous, reason:"NO_CORRELATED_HOST_RECEIPT", detail:outputShape(update)};
  if (!validId || evidence.stage !== "PROMPT" || !evidence.sameSession || !evidence.verifiedPolicy ||
      previous && (previous.toolCallId !== update.toolCallId || ["failed","completed"].includes(previous.status) ||
        ["name","args","rawInput"].some(k => previous[k] !== undefined && update[k] !== undefined && !isDeepStrictEqual(previous[k], update[k])))) return receipt;
  const call = {...previous,...update};
  const request = denyRequestReceipt(call, evidence.serverName);
  if (request.requestedName === "OTHER") return receipt;
  const permits = evidence.permits.filter(r => r.callRef === callRef && r.code === "ALLOW_ONCE");
  const hooks = evidence.hooks.filter(r => r.event === "pretool" && r.policyHash === evidence.policyHash);
  // A hook journal entry has no ACP call ID. An indistinguishable earlier call
  // in this task makes arguments alone insufficient for attribution.
  if (failed && !permits.length && evidence.onlyCall && hooks.length === 1) {
    const h = hooks[0];
    if (h.allowed === false && uuid.test(h.id) && Object.entries(request).every(([k,v]) => h[k] === v)) {
      return {...receipt,source:"HOST_HOOK",receiptId:h.id,reason:"MATCHED_PRETOOL_DENIAL",
        ...(isHookPolicyCode(h.denialCode)?{policyCode:h.denialCode}:{})};
    }
  }
  if (!reply || permits.length !== 1 || !call.name?.startsWith("mcp_"+evidence.serverName+"_")) return receipt;
  const operation = call.name.slice(("mcp_"+evidence.serverName+"_").length);
  const args = {...call.args};
  delete args.toolSummary;
  if (permits[0].tool !== operation || permits[0].argsDigest !== workspaceCallDigest(evidence.serverName,operation,args)) return receipt;
  const results = evidence.broker.filter(r => r.phase === "RESULT" && r.auditId === reply.auditId);
  if (results.length === 1 && results[0].allowed === false && results[0].tool === operation &&
      results[0].contractHash === evidence.contractHash && results[0].code === reply.code)
    return {...receipt,source:"BROKER",receiptId:reply.auditId,reason:"MATCHED_BROKER_DENIAL"};
  return receipt;
}

// Call only after matching our outstanding request ID. These standard errors
// identify rejection of the RPC method/parameters, never rejection of a tool.
function rpcFailureReceipt(message, pending, stage) {
  if (!pending || message.id !== pending.id || message.jsonrpc !== "2.0" || Object.hasOwn(message,"result") ||
      !Number.isInteger(message.error?.code)) return null;
  const reasons = new Map([[-32601,"RPC_METHOD_NOT_FOUND"],[-32602,"RPC_INVALID_PARAMS"]]);
  const reason = reasons.get(message.error.code);
  return {source:reason ? "ACP_PEER" : "UNKNOWN",scope:"rpc_request",callRef:null,receiptId:null,stage,
    firstFrame:null,reason:reason || "RPC_ERROR_ORIGIN_UNSPECIFIED",detail:{method:pending.method,code:message.error.code}};
}

// Post-failure traffic is observation-only. A model's final explanation (and
// an end_turn) cannot replace the evidence for the earlier failed tool call.
function stoppedPromptReply(message,pending) {
  if (!pending || pending.method!=="session/prompt" || message?.id!==pending.id || message.jsonrpc!=="2.0" ||
      Object.hasOwn(message,"method") || Object.hasOwn(message,"error")===Object.hasOwn(message,"result")) return null;
  if (Object.hasOwn(message,"error")) {
    const receipt=rpcFailureReceipt(message,pending,"PROMPT");
    return receipt ? {type:"rpc_error",reason:receipt.reason,code:receipt.detail.code} : null;
  }
  const stop=message.result?.stopReason;
  if (typeof stop!=="string") return null;
  const known=["end_turn","max_tokens","max_turn_requests","refusal","cancelled"];
  return {type:"prompt_result",stopReason:known.includes(stop)?stop:"other"};
}
module.exports={boundHookDenial,toolFailureReceipt,rpcFailureReceipt,stoppedPromptReply,isHookPolicyCode};
