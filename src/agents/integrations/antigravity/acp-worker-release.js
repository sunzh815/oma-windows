"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const {readRuntimeRebind} = require("./acp-runtime-rebind");
const root = path.resolve(__dirname,"../../../..");
const parent = path.join(root,"work/diagnostics/agy-acp-worker-features");
const releaseFile = path.join(root,"work/approvals/agy-acp-worker-features.json");
const features = Object.freeze(["filesystem_read","filesystem_write","coding","repo_analysis","persistent_session"]);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function checkedStage(dir) {
  if (typeof dir!=="string" || path.dirname(dir)!==parent || !/^run-[a-zA-Z0-9_-]+$/.test(path.basename(dir)) ||
      fs.realpathSync(dir)!==dir) throw Error("ACP_WORKER_STAGE_INVALID");
  return dir;
}
function implementationBinding(fileHash = file => digest(fs.readFileSync(file))) {
  const dependencies = ["desktop-delivery","acp-read-host-grant","acp-worker-features","acp-worker-release","acp-production-file-task","acp-production-repo-task",
    "acp-session-delivery","acp-session-preflight","acp-task-session","acp-session-wire","acp-file-delivery","acp-workspace-candidate-adapter",
    "acp-workspace-grant","staged-write-broker","scoped-file-broker","acp-client","acp-adapter","host-integration"];
  const files = [...dependencies.map(f=>path.join(__dirname,f+".js")),
    ...["scripts/agy-acp-task-hook.js","src/agents/integrations/antigravity/text-route.js","scripts/diagnose-agy-acp-read-channel.js","src/gateway/external-coordinator-gateway.js","src/agents/registry/worker-route-registry.js",
      "work/build/oma-file-guard/oma-file-guard.exe","work/build/oma-write-guard/oma-write-guard.exe"].map(f=>path.join(root,f))];
  return digest(JSON.stringify(files.map(file=>[path.relative(root,file),fileHash(file)])));
}
function readReceipt(dir) {
  const file=path.join(checkedStage(dir),"acceptance.json");
  if(fs.realpathSync(file)!==file || !fs.lstatSync(file).isFile() || fs.statSync(file).size>2097152)throw Error("ACP_RECEIPT_INVALID");
  const bytes=fs.readFileSync(file);
  return {receipt:JSON.parse(bytes),sha:digest(bytes)};
}
function acceptedFeatures(receipt) {
  if(!["PASS","PARTIAL"].includes(receipt.status) || !Array.isArray(receipt.capabilities) ||
      !Array.isArray(receipt.runIds) || !receipt.runIds.length || !receipt.binding) return [];
  return features.filter(name=>receipt.capabilities.includes(name) && receipt.checks?.[name]===true);
}
function releaseReader(stageRoot) {
  const stage=stageRoot && checkedStage(stageRoot);
  let loaded;
  // An unavailable optional backend may close these extensions. The base
  // runtime and other Workers must still be able to start.
  try {loaded=implementationBinding();} catch {return ()=>null;}
  return () => {
    try {
      if(implementationBinding()!==loaded) return null;
      if(stage) return {transport:"acp",capabilities:features,evidenceId:path.basename(stage),qualificationOnly:true};
      const approvalBytes=fs.readFileSync(releaseFile);
      const entry=JSON.parse(approvalBytes);
      if(entry.approval?.authority!=="user" || !entry.approval.request?.trim() ||
          !Array.isArray(entry.capabilities) || (entry.capabilities.includes("filesystem_write") &&
          !entry.approval.transactionApproval?.trim()) || !/^run-[a-zA-Z0-9_-]+$/.test(entry.stage))return null;
      const {receipt,sha}=readReceipt(path.join(parent,entry.stage));
      if(sha!==entry.sha256 || receipt.mode!=="stage" || receipt.stage!==entry.stage ||
          !isDeepStrictEqual(entry.capabilities,acceptedFeatures(receipt)))return null;
      if(receipt.binding!==loaded) {
        const rebind=readRuntimeRebind()?.workerFeatures;
        if(rebind?.approvalSha256!==digest(approvalBytes) || rebind.qualifiedBinding!==receipt.binding ||
            rebind.activeBinding!==loaded) return null;
      }
      return {transport:"acp",evidenceId:entry.stage,capabilities:entry.capabilities};
    } catch {return null;}
  };
}
module.exports={releaseReader,acceptedFeatures,implementationBinding,readReceipt,checkedStage,features,parent,releaseFile,root,digest};
