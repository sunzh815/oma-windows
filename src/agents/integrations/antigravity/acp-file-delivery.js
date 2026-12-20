"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { normalizeWorkerContract, isPathInside } = require("../../../execution/workspace-contract");
const { captureReviewChanges } = require("../../../workflow/host-text-review");
const { AcpWorkspaceCandidateAdapter, PROFILE } = require("./acp-workspace-candidate-adapter");
const { digest, stagingRoot } = require("./acp-workspace-grant");
const { ScopedFileBroker, relativePath } = require("./scoped-file-broker");
const { StagedWriteBroker } = require("./staged-write-broker");
const { assertAcceptedExit } = require("../../../../scripts/agy-acp-workspace-lifecycle");

function requireThat(condition, code) { if (!condition) throw Object.assign(new Error(code), {code}); }
function fileExitDisposition(raw, tree, contract, evidence) {
  requireThat(raw.status==="WORKSPACE_PROPOSAL_OBSERVED" && raw.terminal==="end_turn" && !raw.error,
    "HOST_RESULT_NOT_ACCEPTED");
  return assertAcceptedExit(raw,tree,contract,evidence);
}
function snapshot(entries) {
  return { files: new Map(entries.map(({path, text, sha256})=>[path,{hash:sha256,content:Buffer.from(text)}])) };
}
function validateOutputs(contract, after) {
  for (const file of contract.outputs) requireThat(after.files.has(file),"REQUIRED_ARTIFACT_MISSING");
  for (const check of contract.acceptance) {
    const text = after.files.get(check.path).content.toString("utf8");
    const checks = {
      exists:()=>true, non_empty:()=>text.length>0, exact_text:()=>text===check.value,
      contains:()=>text.includes(check.value), contains_all:()=>check.value.every(s=>text.includes(s))
    };
    requireThat(Object.hasOwn(checks,check.kind),"ACP_UNSUPPORTED_OUTPUT_FORMAT");
    requireThat(checks[check.kind](),"ARTIFACT_ACCEPTANCE_FAILED");
  }
}

// The Host constructs one adapter for one owner task. Nothing in a submitted Plan
// can mint this grant, select a commit target or register a production capability.
class AcpFileDeliveryCandidate {
  constructor(grant) {
    this.contract = normalizeWorkerContract(grant.workerContract);
    this.target = path.resolve(grant.workspace);
    requireThat(grant.workspace===this.target && this.target===path.resolve(grant.projectRoot,this.contract.workspace)
      && this.target!==path.resolve(grant.workerRoot) && isPathInside(grant.workerRoot,this.target)
      && fs.realpathSync(this.target)===this.target && fs.statSync(this.target).isDirectory(),"HOST_WORKSPACE_MISMATCH");
    requireThat(typeof grant.validate==="function" && typeof grant.runId==="string" && typeof grant.taskId==="string","INVALID_HOST_GRANT");
    this.readFiles = structuredClone(grant.readFiles);
    this.writeFiles = structuredClone(grant.writeFiles);
    requireThat(isDeepStrictEqual(this.writeFiles.map(w=>w.path).sort(),[...this.contract.allowedChanges].sort()),"HOST_WRITE_MANIFEST_MISMATCH");
    for(const file of [...this.readFiles,...this.contract.allowedChanges]) requireThat(relativePath(file)===file,"NON_CANONICAL_GRANT");
    requireThat(grant.authorizeCommit===undefined || typeof grant.authorizeCommit==="function","INVALID_HOST_COMMIT_AUTHORIZER");
    this.authorizeCommit=grant.authorizeCommit;
    this.validate=grant.validate;this.runId=grant.runId;this.taskId=grant.taskId;this.used=false;
    this.candidate=new AcpWorkspaceCandidateAdapter({authorizeTask:(_task,context)=>
      context.runId===this.runId&&context.taskId===this.taskId ? this.activeGrant : null});
  }
  healthCheck(){return this.candidate.healthCheck();}
  cancel(id){if(this.runtimeTaskId!==id || !this.controller || this.controller.signal.aborted)return false;
    this.controller.abort(Error("CANCELLED"));this.candidate.cancel(id);return true;}
  async runTask(task,context){
    const failure=(error,metadata={})=>({status:error.code==="CANCELLED"?"CANCELLED":error.code==="HARD_TIMEOUT"?"TIMEOUT":"ERROR",
      response:"",artifacts:[],error:{code:error.code||"ACP_FILE_DELIVERY_FAILED",message:error.message},metadata});
    if(this.used||context?.runId!==this.runId||context?.taskId!==this.taskId||task?.cwd!==this.target||
        task.executionProfile!==PROFILE||task.metadata?.role!=="owner"||
        !context.requirements?.some(c=>c==="filesystem_write"||c==="coding"))
      return failure(Object.assign(Error("File delivery requires the exact Host owner task"),{code:"HOST_GRANT_REQUIRED"}));
    this.used=true;this.runtimeTaskId=task.taskId;
    const controller=this.controller=new AbortController();
    const cancel=()=>this.cancel(task.taskId);
    context.abortSignal?.addEventListener("abort",cancel,{once:true});
    if(context.abortSignal?.aborted)cancel();
    const metadata={qualificationOnly:true,committed:false};
    let importer;
    try {
      requireThat(isDeepStrictEqual(normalizeWorkerContract(task.metadata.workerContract),this.contract),"HOST_WORKER_CONTRACT_MISMATCH");
      requireThat(Number.isInteger(task.timeoutMs)&&task.timeoutMs>=1000&&task.timeoutMs<=90000,"INVALID_TASK_DEADLINE");
      const deadline=Date.now()+task.timeoutMs, expiresAt=new Date(deadline).toISOString();
      const live=()=>{
        requireThat(!controller.signal.aborted,"CANCELLED");requireThat(Date.now()<deadline,"HARD_TIMEOUT");
        requireThat(fs.realpathSync(this.target)===this.target,"HOST_WORKSPACE_CHANGED");
      };
      live();
      fs.mkdirSync(stagingRoot,{recursive:true});
      const evidence=fs.mkdtempSync(path.join(stagingRoot,"delivery-"));
      metadata.deliveryEvidence=evidence;
      const audit=path.join(evidence,"host-files.jsonl");
      const reader=new ScopedFileBroker({version:1,workspace:this.target,readFiles:this.readFiles,expiresAt},{auditPath:audit});
      const source=this.readFiles.map(file=>reader.read(file)),before=snapshot(source);
      // The native guard will check these hashes again inside the destination transaction.
      for(const w of this.writeFiles){
        requireThat(w.expectedHash===(before.files.get(w.path)?.hash??null),"WRITE_BASELINE_MISMATCH");
      }
      let approved;
      this.activeGrant={runId:this.runId,taskId:this.taskId,files:source.map(({path,text})=>({path,text})),
        readFiles:this.readFiles,writeFiles:this.writeFiles,
        allowedOperations:["read_file","write_file",...(this.writeFiles.some(w=>w.allowDelete)?["delete_file"]:[])],
        accept:async ({changes,response,signal})=>{
          live(); const after={files:new Map(before.files)};
          requireThat(changes.length>0,"NO_FILE_CHANGES");
          for(const c of changes){
            requireThat(this.contract.allowedChanges.includes(c.path),"UNDECLARED_CHANGE");
            if(c.operation==="delete")after.files.delete(c.path);
            else after.files.set(c.path,{content:Buffer.from(c.text),hash:c.sha256});
          }
          validateOutputs(this.contract,after);
          if(await this.validate({files:new Map([...after.files].map(([name,v])=>[name,v.content.toString("utf8")])),response,signal})!==true)return false;
          live();approved={changes:structuredClone(changes),after};return true;
        }};
      const baselinePrompt = this.writeFiles.map(({path,expectedHash}) => ({path,expectedHash}));
      const scopedTask = {...task,prompt:task.prompt+"\nHost-supplied initial file versions: "+JSON.stringify(baselinePrompt)+
        ". For the first edit of an existing file, read it and compare its sha256 with its listed initial version. If they differ, stop. Pass the matching hash verbatim as expectedHash. Further edits must use the latest staged version from the broker."};
      const result=await this.candidate.runTask(scopedTask,{...context,abortSignal:controller.signal},deadline);
      metadata.evidence=result.metadata?.evidence;
      if(result.status!=="SUCCESS")return {...result,metadata:{...result.metadata,...metadata}};
      live();requireThat(approved&&result.metadata.correctness&&result.metadata.cleanupComplete,"UNVERIFIED_CANDIDATE");
      const readRaw=name=>JSON.parse(fs.readFileSync(path.join(result.metadata.evidence,name),"utf8"));
      const raw=readRaw("summary.json"), submitted=readRaw("proposal.json"), srcContract=readRaw("contract.json");
      requireThat(srcContract.runId===this.runId&&srcContract.taskId===this.taskId&&submitted.contractHash===digest(JSON.stringify(srcContract))
        &&isDeepStrictEqual(srcContract.writeFiles,this.writeFiles)&&isDeepStrictEqual(srcContract.readFiles,this.readFiles),"CANDIDATE_CONTRACT_CHANGED");
      metadata.exitDisposition=fileExitDisposition(raw,readRaw("process-tree.json"),srcContract,result.metadata.evidence);
      const checks={trustedTerminal:Boolean(metadata.exitDisposition),
        schemaValid:raw.wireSha256===digest(result.response)&&raw.promptCount===1,semanticPass:result.metadata.correctness===true,
        toolPolicyPass:raw.workspaceHookVerified===true&&readRaw("joined-evidence.json").pass===true,
        authReady:raw.authEvidenceCount===0&&!raw.error,cleanupComplete:result.metadata.cleanupComplete===true,
        noResidualProcesses:raw.remainingAgy===0};
      requireThat(Object.values(checks).every(v=>v===true),"HOST_RESULT_NOT_ACCEPTED");
      for(const entry of source)requireThat(reader.read(entry.path).sha256===entry.sha256,"HOST_INPUT_CHANGED");
      const destination={...srcContract,workspace:this.target,
        expiresAt:new Date(Math.min(Date.parse(srcContract.expiresAt),deadline)).toISOString()};
      importer=new StagedWriteBroker(destination,{auditPath:audit,authorizeCommit:key=>{
        live();
        requireThat(!this.authorizeCommit || this.authorizeCommit(key)===true,"HOST_COMMIT_AUTHORIZATION_REVOKED");
        return {...key,...checks};
      }});
      for(const c of approved.changes){
        const args={path:c.path,expectedHash:c.expectedHash};if(c.operation==="write")args.text=c.text;
        const staged=importer.callTool(c.operation==="delete"?"delete_file":"write_file",args);
        requireThat(staged.ok,staged.code);
      }
      requireThat(isDeepStrictEqual(importer.pendingForHost().changes,submitted.changes),"DELIVERY_PROPOSAL_MISMATCH");
      live();const receipt=importer.commit();metadata.committed=receipt.state==="COMMITTED";
      const changed=receipt.changes.map(c=>c.path);
      requireThat(metadata.committed&&changed.length===approved.changes.length&&receipt.changes.every(c=>
        c.afterHash===(approved.after.files.get(c.path)?.hash??null)),"COMMIT_RECEIPT_MISMATCH");
      fs.writeFileSync(path.join(evidence,"commit.json"),JSON.stringify({runId:this.runId,taskId:this.taskId,checks,
        sourceContract:submitted.contractHash,destinationContract:importer.contractHash,receipt},null,2),{flag:"wx"});
      return {...result,artifacts:this.contract.outputs.map(file=>({path:file,kind:"file",verified:true,sha256:approved.after.files.get(file).hash})),
        metadata:{...result.metadata,...metadata,deliveryWorkspace:this.target,changedFiles:changed,
          reviewChanges:captureReviewChanges(this.contract.allowedChanges,changed,before,approved.after)}};
    }catch(error){return failure(error,{...metadata,commitState:importer?.state});}
    finally{this.activeGrant=null;this.controller=null;context.abortSignal?.removeEventListener("abort",cancel);}
  }
}
module.exports={AcpFileDeliveryCandidate,validateOutputs,fileExitDisposition};
