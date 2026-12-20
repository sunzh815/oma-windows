"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldToHost } = require("node:timers/promises");
const { spawnSync } = require("node:child_process");
const { isDeepStrictEqual: same } = require("node:util");
const { HOST_BRIDGE_DISPATCH } = require("../../capability/bridge-dispatch");
const { BASE } = require("./acp-adapter");
const { VERSION, FINGERPRINT } = require("./acp-client");
const { AcpWorkspaceCandidateAdapter, PROFILE: workspaceProfile } = require("./acp-workspace-candidate-adapter");
const { stagingRoot, digest } = require("./acp-workspace-grant");
const { readTools } = require("./acp-read-tool-gate");
const { workspaceCallDigest } = require("./acp-workspace-operations");
const { ScopedFileBroker, relativePath } = require("./scoped-file-broker");
const { validateHostGrant } = require("./read-production");
const { assertAcceptedExit } = require("../../../../scripts/agy-acp-workspace-lifecycle");
const { verifyReadDiscovery } = require("../../../../scripts/verify-agy-acp-read");

const profile = "scoped_workspace_read";
const allowedCapabilities = [...BASE, "filesystem_read"];
function check(condition, code) { if (!condition) throw Error(code); }
function failure(code) { return { status:"ERROR",response:"",artifacts:[],error:{code,message:code} }; }

// This is checked before a process or a lease is opened. Production can only
// use the isolated copy constructed by the Host, never a signed test fixture.
function assertReadSnapshot(fixture) {
  check(!fixture.boundaryFixture && !fixture.boundaryApproval &&
    fixture.contract.workspace === path.join(fixture.dir, "source") &&
    same(fixture.contract.writeFiles, []) && same(fixture.allowedOperations, readTools) &&
    fixture.contract.readFiles.length > 0 &&
    same(Object.keys(fixture.sourceHashes).sort(), [...fixture.contract.readFiles].sort()),
    "ACP_PRODUCTION_READ_SNAPSHOT_REQUIRED");
}

function readEvidence(dir, name, lines = false) {
  const file = path.join(dir, name), stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 16 * 1024 * 1024 &&
    fs.realpathSync(file) === file, "ACP_READ_EVIDENCE_PATH_INVALID");
  const text = fs.readFileSync(file, "utf8");
  return lines ? text.split(/\r?\n/).filter(Boolean).map(JSON.parse) : JSON.parse(text);
}

function verifyDelivery({response, changes, evidence: dir, operations}, grant, sourceHashes) {
  check(path.dirname(dir) === stagingRoot && /^candidate-[a-zA-Z0-9]+$/.test(path.basename(dir)) &&
    fs.realpathSync(dir) === dir, "ACP_READ_EVIDENCE_PATH_INVALID");
  const contract = readEvidence(dir, "contract.json"), report = readEvidence(dir, "summary.json");
  const manifest = readEvidence(dir, "source-manifest.json"), tree = readEvidence(dir, "process-tree.json");
  const proposal = readEvidence(dir, "proposal.json"), policy = readEvidence(dir, "workspace-policy.json");
  check(contract.runId === grant.runId && contract.taskId === grant.ownerTaskId &&
    contract.workspace === path.join(dir, "source") && same(contract.readFiles, grant.readFiles) &&
    same(contract.writeFiles, []) && same(changes, []) && same(proposal.changes, []) &&
    proposal.contractHash === digest(JSON.stringify(contract)) && same(manifest.sourceHashes, sourceHashes) &&
    same(manifest.allowedOperations, readTools) && manifest.contractSha256 === proposal.contractHash &&
    policy.runId === contract.runId && policy.taskId === contract.taskId && policy.boundaryApprovalHash === null &&
    same(policy.allowedOperations, readTools) && /^oma_workspace_[a-f0-9]{32}$/.test(policy.serverName),
    "ACP_READ_GRANT_EVIDENCE_MISMATCH");
  check(report.productionRead === true && report.status === "WORKSPACE_PROPOSAL_OBSERVED" &&
    report.runtimeVersion === VERSION && report.runtimeFingerprint === FINGERPRINT && report.terminal === "end_turn" &&
    report.promptCount === 1 && !report.error && report.authEvidenceCount === 0 &&
    same(report.effectiveConfig, {model:"gemini-4-hydrogen",thought_level:"high",mode:"default"}) &&
    report.wireSha256 === digest(response) && report.workspaceHookVerified === true &&
    readEvidence(dir, "joined-evidence.json").pass === true &&
    report.cleanup === true && report.remainingAgy === 0 && tree.complete === true &&
    [tree.residuals,tree.unownedScoped,tree.errors].every(rows=>Array.isArray(rows) && rows.length === 0),
    "ACP_READ_TERMINAL_NOT_VERIFIED");
  const broker = readEvidence(dir, "broker-audit.jsonl", true);
  verifyReadDiscovery(report, contract, tree, broker);
  const receipts = broker.filter(row=>row.phase === "RESULT");
  const readHashes = new Map(grant.readFiles.map(file=>[
    workspaceCallDigest(policy.serverName,"read_file",{path:file}),sourceHashes[file]
  ]));
  check(same(operations, report.operations) && operations.length > 0 && receipts.length === operations.length &&
    receipts.every((r,i)=>r.contractHash === proposal.contractHash && r.allowed === true && readTools.includes(r.tool) &&
      r.tool === operations[i].operation && typeof r.auditId === "string" && r.auditId.length > 0 &&
      (r.tool !== "read_file" || readHashes.has(operations[i].argsDigest) && readHashes.get(operations[i].argsDigest) === r.sha256)) &&
    new Set(receipts.map(r=>r.auditId)).size === receipts.length, "ACP_READ_OPERATION_NOT_VERIFIED");
  return { profile, evidence:dir, runId:contract.runId, taskId:contract.taskId, sourceHashes, operations:receipts.map(({tool,auditId})=>({tool,auditId})),
    exitDisposition:assertAcceptedExit(report,tree,contract,dir) };
}

function approved(route) {
  return route?.transport === "acp" && route.profile === profile && typeof route.evidenceId === "string" &&
    route.evidenceId.length > 0 && same(route.capabilities, ["filesystem_read"]);
}

// Only the Host supplies the grant lookup, allowed roots, and production
// approval. Task text, task cwd, and model output cannot extend the file list.
function createAcpScopedReadAdapter({ authorizeTask, workspaceRoots, getApprovedRoute, runCandidate } = {}) {
  const roots = (workspaceRoots ?? []).map(root => {
    check(typeof root === "string" && path.isAbsolute(root) && path.resolve(root) !== path.parse(root).root, "ACP_READ_ROOT_REQUIRED");
    return path.resolve(root);
  });
  let active;
  async function runTask(task, context = {}) {
    const route = getApprovedRoute?.();
    if (!approved(route)) return failure("ACP_SCOPED_READ_ROUTE_NOT_APPROVED");
    const role = task?.metadata?.role;
    if (context[HOST_BRIDGE_DISPATCH] !== true || context.agentId !== "antigravity" || !context.runId || !context.taskId ||
      task?.executionProfile !== profile || !["owner","researcher"].includes(role) ||
      [task.metadata, context.metadata].some(m => m && (m.role && m.role !== role ||
        ["reviewPackage","nestedOmaRun","workerContract","testContract","sessionContract","analysisContract","acpReadTool"].some(k=>m[k]))) ||
      !Array.isArray(context.requirements) || !context.requirements.includes("filesystem_read") ||
      context.requirements.some(cap=>!allowedCapabilities.includes(cap)) || !Number.isSafeInteger(task.timeoutMs) ||
      task.timeoutMs < 1000 || task.timeoutMs > 90000) return failure("ACP_READ_HOST_ASSIGNMENT_REQUIRED");
    if (!roots.length || typeof authorizeTask !== "function") return failure("ACP_READ_HOST_GRANT_REQUIRED");
    if (active) return failure("ACP_READ_BUSY");
    const evidenceId = route.evidenceId, deadline = Date.now() + task.timeoutMs;
    const checkRoute = () => {
      const current = getApprovedRoute();
      check(approved(current) && current.evidenceId === evidenceId, "ACP_SCOPED_READ_ROUTE_CHANGED");
    };
    let receipt;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const candidate = new AcpWorkspaceCandidateAdapter({
      runCandidate(fixture, options) {
        assertReadSnapshot(fixture);
        const launch = runCandidate ?? require("../../../../scripts/diagnose-agy-acp-read-channel").runCandidateWorkspace;
        return launch(fixture, {...options, productionRead:true});
      },
      authorizeTask: async () => {
        const grant = structuredClone(await authorizeTask(task, context));
        const { workspace, readFiles } = validateHostGrant(grant, context, roots, stagingRoot);
        check(workspace === grant.workspace && fs.realpathSync(workspace) === workspace &&
          same(grant.readFiles,readFiles) && readFiles.length <= 128 && readFiles.every(f=>relativePath(f) === f),
          "ACP_READ_MANIFEST_INVALID");
        // The pinned MCP broker does not escape non-ASCII names when it talks
        // to the Windows guard. Reject those names before copying or dispatch.
        check([stagingRoot,...readFiles].every(name=>/^[\x20-\x7e]+$/.test(name)), "ACP_READ_FILENAME_ENCODING_UNSUPPORTED");
        const reader = new ScopedFileBroker({version:1,workspace,readFiles,expiresAt:new Date(deadline).toISOString()},
          {auditPath:path.join(stagingRoot,"source-read.jsonl"),spawn(program,args,options) {
            // The business workspace itself can have a Unicode path. JSON
            // escapes reach .NET Console.In unchanged under legacy code pages.
            const input = options.input.replace(/[^\x00-\x7f]/g, unit=>"\\u"+unit.charCodeAt(0).toString(16).padStart(4,"0"));
            return spawnSync(program,args,{...options,input});
          }});
        const live = () => {
          check(!controller.signal.aborted, "CANCELLED");
          check(Date.now() < deadline, "HARD_TIMEOUT");
        };
        const files = [], sourceHashes = Object.create(null);
        let size = 0;
        for (const file of readFiles) {
          await yieldToHost(); live();
          const entry = reader.read(file);
          size += entry.bytes;
          check(size <= 2 * 1024 * 1024, "SOURCE_LIMIT");
          // ScopedFileBroker decodes UTF-8 with BOM handling. Preserve the
          // exact bytes in the snapshot so the broker's hashes match the Host.
          const text = digest(entry.text) === entry.sha256 ? entry.text : "\uFEFF" + entry.text;
          check(digest(text) === entry.sha256, "ACP_READ_SOURCE_HASH_MISMATCH");
          files.push({path:file,text}); sourceHashes[file] = entry.sha256;
        }
        live(); checkRoute();
        return {runId:context.runId,taskId:context.taskId,files,readFiles,writeFiles:[],allowedOperations:[...readTools],
          accept(job) {
            live();
            receipt = verifyDelivery(job,grant,{...sourceHashes});
            return true;
          }};
      }
    });
    active = {id:task.taskId, candidate, abort};
    context.abortSignal?.addEventListener("abort",abort,{once:true});
    if (context.abortSignal?.aborted) abort();
    try {
      const result = await candidate.runTask({taskId:task.taskId,prompt:task.prompt,timeoutMs:task.timeoutMs,
        metadata:{role},executionProfile:workspaceProfile}, {...context,abortSignal:controller.signal}, deadline);
      if (result.status !== "SUCCESS") {
        const {qualificationOnly,scope,...metadata} = result.metadata;
        return {...result,metadata:{...metadata,profile}};
      }
      checkRoute();
      check(receipt && result.metadata.cleanupComplete && result.metadata.correctness, "ACP_READ_RECEIPT_MISSING");
      return {...result, metadata:{transport:"acp",evidence:receipt.evidence,readProduction:{...receipt,evidenceId},
        attemptsCount:result.metadata.attemptsCount,durationMs:result.metadata.durationMs,timing:result.metadata.timing,
        cleanupComplete:true,correctness:true}};
    } catch (error) {
      return failure(error.message === "ACP_SCOPED_READ_ROUTE_CHANGED" ? error.message : "ACP_READ_DELIVERY_FAILED");
    } finally {
      controller.abort();
      context.abortSignal?.removeEventListener("abort",abort);
      active = null;
    }
  }
  return {runTask, cancel(id) { if (!active || active.id !== id) return false; active.abort(); return true; }};
}

module.exports = { createAcpScopedReadAdapter, assertReadSnapshot, verifyDelivery };
