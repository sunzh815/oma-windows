"use strict";

const {createHash} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");

const readTools = Object.freeze(["read_file", "list_files", "search_text"]);
const refusal = "ACP_READ_TOOL_NOT_ROUTABLE";

function validateSelector(selector) {
  if (!selector || typeof selector !== "object" || Array.isArray(selector) ||
      !["mcp", "native"].includes(selector.channel) ||
      typeof selector.name !== "string" || !/^[a-z][a-z0-9_]{0,127}$/.test(selector.name)) {
    throw Error("INVALID_ACP_READ_TOOL_SELECTOR");
  }
  const keys = Object.keys(selector).sort();
  if (selector.channel === "native" && isDeepStrictEqual(keys, ["channel", "name"])) {
    return {channel: "native", name: selector.name};
  }
  if (selector.channel === "mcp" && isDeepStrictEqual(keys, ["channel", "name", "server"]) &&
      typeof selector.server === "string" && /^[a-z][a-z0-9_]{0,127}$/.test(selector.server)) {
    return {channel: "mcp", server: selector.server, name: selector.name};
  }
  throw Error("INVALID_ACP_READ_TOOL_SELECTOR");
}

function selectedReadTool(task, context) {
  const selections = [task.metadata, context.metadata]
    .filter(metadata => metadata && Object.hasOwn(metadata, "acpReadTool"))
    .map(metadata => validateSelector(metadata.acpReadTool));
  if (selections.length === 2 && !isDeepStrictEqual(...selections)) throw Error("ACP_READ_TOOL_SELECTOR_MISMATCH");
  return selections[0];
}

function routable(selector, allowedOperations) {
  return selector.channel === "mcp" && selector.server === "oma_workspace" &&
    readTools.includes(selector.name) && allowedOperations.includes(selector.name);
}

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function grantDigest(binding) {
  const invalid = "ACP_READ_GRANT_BINDING_INVALID";
  if (!binding || !isDeepStrictEqual(Object.keys(binding).sort(), ["allowedOperations","fixture","readFiles","writeFiles"])) {
    throw Error(invalid);
  }
  const {fixture,readFiles,writeFiles,allowedOperations}=binding;
  if (!Array.isArray(readFiles) || !readFiles.length || readFiles.length>128 ||
      !readFiles.every(file=>typeof file==="string" && file.length>0) ||
      !Array.isArray(writeFiles) || writeFiles.length ||
      !Array.isArray(allowedOperations) || !allowedOperations.length ||
      new Set(allowedOperations).size!==allowedOperations.length || !allowedOperations.every(op=>readTools.includes(op))) {
    throw Error(invalid);
  }
  let attestation=null;
  if (fixture!==null) {
    if (!fixture || !isDeepStrictEqual(Object.keys(fixture).sort(), ["batch","profile","sample","sha256"]) ||
        fixture.profile!==require("./acp-read-fixture").profile || !/^fixtures-[a-zA-Z0-9]+$/.test(fixture.batch) ||
        !/^sample-(0[1-9]|1[0-9]|2[0-3])$/.test(fixture.sample) || !/^[0-9a-f]{64}$/.test(fixture.sha256)) {
      throw Error(invalid);
    }
    attestation={profile:fixture.profile,batch:fixture.batch,sample:fixture.sample,sha256:fixture.sha256};
  }
  return digest({fixture:attestation,readFiles,writeFiles,allowedOperations});
}

function denialReceipt(runId, taskId, selector, grantBinding) {
  return {
    stage: "PRE_DISPATCH", code: refusal, runId, taskId,
    requestSha256:digest(selector), grantSha256:grantDigest(grantBinding),
    dispatches: 0, prompts: 0, brokerCalls: 0,
  };
}

class ReadToolRefusal extends Error {
  constructor(runId, taskId, selector, grantBinding) {
    super(refusal);
    this.receipt = denialReceipt(runId, taskId, selector, grantBinding);
  }
}

// The grant has already been validated. A selector can only narrow that grant.
function selectReadOperations(grant, allowedOperations, selector, fixture=null) {
  if (selector === undefined) return allowedOperations;
  if (grant.writeFiles.length) throw Error("ACP_READ_TOOL_SCOPE_REQUIRED");
  if (!routable(selector, allowedOperations)) {
    throw new ReadToolRefusal(grant.runId, grant.taskId, selector, {
      fixture, readFiles:grant.readFiles, writeFiles:grant.writeFiles, allowedOperations,
    });
  }
  return [selector.name];
}

function verifyPreDispatchReceipt(receipt, {runId, taskId, selector, grantBinding}) {
  const normalized = validateSelector(selector);
  const expected = denialReceipt(runId, taskId, normalized, grantBinding);
  if (![runId, taskId].every(id => typeof id === "string" && id.length > 0 && id.length <= 256) ||
      routable(normalized, grantBinding.allowedOperations) || !isDeepStrictEqual(receipt, expected)) {
    throw Error("ACP_PRE_DISPATCH_RECEIPT_UNVERIFIED");
  }
  return true;
}

module.exports = {readTools, ReadToolRefusal, selectedReadTool, selectReadOperations, verifyPreDispatchReceipt};
