"use strict";
const { MAX_BYTES, MAX_FILES } = require("./analysis-contract");

// Only publish file and citation receipts for an actual Host analysis contract.
// Raw responses, local audit paths and model session IDs remain in FileRunStore.
function analysisReceiptForTask(planned, result) {
  const files = planned?.analysisContract?.sourceFiles;
  const r = result?.metadata?.repoAnalysis;
  const phases = ["list", "read", "report"];
  if (result?.status !== "SUCCESS" || !Array.isArray(files) || !files.length || files.length > MAX_FILES ||
    new Set(files).size !== files.length ||
    !Array.isArray(r?.manifest) || r.manifest.length !== files.length || !Array.isArray(r.citations) || !r.citations.length ||
    !r.manifest.every(f=>f && typeof f.path==="string") ||
    !Array.isArray(r.requests) || r.requests.length !== files.length + 1 || r.requests[0]?.action !== "list_files" ||
    !r.requests.every(q=>q && typeof q.auditId==="string" && q.auditId.length>0) ||
    new Set(r.requests.map(q=>q.auditId)).size!==r.requests.length ||
    !Array.isArray(r.phases) || r.phases.length !== phases.length ||
    !r.phases.every((p,i)=>p?.phase===phases[i] && p.status==="SUCCESS" && p.exitCode===0 && p.cleanupComplete===true && p.residualCount===0)) return null;
  const byPath = new Map(r.manifest.map(f=>[f.path,f]));
  if (byPath.size !== files.length) return null;
  const selected = [];
  for (const file of files) {
    const f = byPath.get(file);
    const request = r.requests.find(q=>q.action==="read_file" && q.path===file);
    if (!f || !/^[a-f0-9]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.bytes) || f.bytes<0 ||
      !request?.auditId || request.sha256!==f.sha256) return null;
    selected.push({path:file,sha256:f.sha256,bytes:f.bytes,auditId:request.auditId});
  }
  if (selected.reduce((sum,f)=>sum+f.bytes,0)>MAX_BYTES ||
    !r.citations.every(c=>c && byPath.has(c.path) && Number.isSafeInteger(c.line) && c.line>0 && typeof c.quote==="string" && c.quote.trim()) ||
    new Set(r.citations.map(c=>c.path)).size!==files.length) return null;
  return {files:selected,citations:r.citations.map(c=>({path:c.path,line:c.line,quote:c.quote}))};
}
module.exports = {analysisReceiptForTask};
