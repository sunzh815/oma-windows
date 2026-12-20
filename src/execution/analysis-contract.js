"use strict";
const { normalizeRelativePath, isProtectedWorkerPath } = require("./workspace-contract");
const MAX_FILES = 3;
const MAX_BYTES = 16384;
const caps = ["repo_analysis","filesystem_read","structured_response"];
const ANALYSIS_SCOPE=Object.freeze({contract:"analysisContract",profile:"host-guarded-static-js",filesystem:"host-manifest-read",
  modelTools:"none",platform:"win32",maxFiles:MAX_FILES,maxBytes:MAX_BYTES,maxDurationMs:90000});
function matchesAnalysisScope(scope) {
  return !!scope && typeof scope==="object" && !Array.isArray(scope) &&
    Object.keys(scope).length===Object.keys(ANALYSIS_SCOPE).length && Object.entries(ANALYSIS_SCOPE).every(([k,v])=>scope[k]===v);
}
function safeRelative(value, field) {
  const normalized = normalizeRelativePath(value,field);
  const segments = value.replace(/\\/g,"/").split("/");
  if (segments.some(s => !s || s.startsWith(".") || /^(?:credentials?|secrets?)(?:\.|$)/i.test(s)) || isProtectedWorkerPath(normalized))
    throw new TypeError(field+" contains a protected or ambiguous path");
  return normalized;
}
function normalizeAnalysisContract(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !["workspace","sourceFiles"].includes(k))) {
    throw new TypeError("analysisContract accepts only workspace and sourceFiles");
  }
  const workspace=safeRelative(value.workspace,"analysisContract.workspace");
  if (!Array.isArray(value.sourceFiles) || !value.sourceFiles.length || value.sourceFiles.length>MAX_FILES) {
    throw new TypeError("Select one to three exact JavaScript source paths");
  }
  const sourceFiles=value.sourceFiles.map(file=>safeRelative(file,"analysisContract.sourceFiles"));
  if(sourceFiles.some(f=>!(/\.[cm]?js$/i.test(f))) || new Set(sourceFiles.map(f=>f.toLowerCase())).size!==sourceFiles.length)
    throw new TypeError("Analysis sources must be distinct JavaScript files");
  return {workspace,sourceFiles};
}
function analysisContractScopeAllowed(task) {
  const required=task.requires ?? task.requirements;
  return ["owner","researcher"].includes(task.role) && !task.executionProfile && !task.workerContract && !task.testContract && !task.sessionContract &&
    Array.isArray(required) && caps.every(c=>required.includes(c)) &&
    required.every(c=>[...caps,"reasoning","transport","timeout","cancel","process_cleanup","oma_task_execution"].includes(c));
}
module.exports={normalizeAnalysisContract,analysisContractScopeAllowed,matchesAnalysisScope,ANALYSIS_SCOPE,MAX_FILES,MAX_BYTES};
