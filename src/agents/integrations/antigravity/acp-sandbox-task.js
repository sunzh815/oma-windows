"use strict";

const {createHash} = require("node:crypto");
const fs = require("node:fs");
const {normalizeTestContract} = require("../../../execution/workspace-contract");
const {testReceiptForTask} = require("../../../execution/test-receipt");
const {createSandboxCommandCandidate} = require("./windows-sandbox-command");

const reporterHash = createHash("sha256").update(fs.readFileSync(require.resolve("../codex/node-test-reporter.cjs"))).digest("hex");
const reject = code => ({status:"ERROR", error:{code}});
const guestNode = "C:\\OMA-Tools\\node.exe";
const guestReporter = "C:\\OMA-Tools\\node-test-reporter.cjs";
// Node imports a custom reporter as an ES module, including on Windows.
const guestReporterUrl = "file:///" + guestReporter.replaceAll("\\", "/");
const quote = text => "'" + text.replaceAll("'","''") + "'";
function guestTestToolchainBound(backend) {
  const toolchain = backend?.binding?.guestNode;
  return Boolean(toolchain && toolchain.executable === guestNode && /^[a-f0-9]{64}$/.test(toolchain.binarySha256) &&
    toolchain.reporter === guestReporter && toolchain.reporterSha256 === reporterHash && toolchain.readOnly === true);
}
function balancedCounts(counts) {
  const outcomes = ["passed", "failed", "cancelled", "skipped", "todo"];
  return counts && Number.isSafeInteger(counts.tests) &&
    outcomes.every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0) &&
    counts.tests === outcomes.reduce((sum, key) => sum + counts[key], 0);
}

// Only the Host supplies the workspace snapshot and resolves the qualified
// supervisor. The two tool scopes are exclusive for the life of a task.
function createAcpSandboxTool({capability, context, testContract, resolveQualifiedSupervisor} = {}) {
  if (!["command","test_execution"].includes(capability) || !context?.taskId ||
      !context.workspace || !Number.isSafeInteger(context.deadlineAtMs) ||
      typeof resolveQualifiedSupervisor !== "function") throw Error("HOST_SANDBOX_SCOPE_REQUIRED");
  const bound = {...context,workspace:structuredClone(context.workspace)};
  if (capability === "command") {
    if (testContract !== undefined) throw Error("MIXED_GUEST_SCOPES");
    return {name:"run_command", invoke:request => createSandboxCommandCandidate({resolveQualifiedSupervisor})(request,bound)};
  }
  const contract = normalizeTestContract(testContract);
  // The production Plan names an assigned Host workspace, whereas the guest
  // accepts only an opaque snapshot ID. Keep the Host path off the guest wire.
  if (contract.workspace !== (bound.contractWorkspace ?? bound.workspace.id)) throw Error("GUEST_TEST_WORKSPACE_MISMATCH");
  const inputHashes = Object.fromEntries(contract.testFiles.map(file => {
    const entry = bound.workspace.files.find(f => f.path === file);
    if (!entry) throw Error("GUEST_TEST_SOURCE_MISSING");
    return [file,entry.sha256];
  }));
  const command = ["&",quote(guestNode),"--test","--test-concurrency=1","--test-timeout=15000",
    quote("--test-reporter="+guestReporterUrl),...contract.testFiles.map(f=>quote("./"+f))].join(" ") + "; exit $LASTEXITCODE";
  return {name:"run_tests", async invoke(args) {
    if (!args || Object.getPrototypeOf(args)!==Object.prototype || Object.keys(args).length) return reject("GUEST_TEST_ARGUMENTS_NOT_ALLOWED");
    let backend;
    try { backend = resolveQualifiedSupervisor(); }
    catch { return {status:"ENVIRONMENT_NOT_READY",error:{code:"SANDBOX_INSTANCE_SUPERVISOR_UNAVAILABLE"}}; }
    if (!backend) return {status:"ENVIRONMENT_NOT_READY",error:{code:"SANDBOX_INSTANCE_SUPERVISOR_NOT_QUALIFIED"}};
    if (!guestTestToolchainBound(backend))
      return {status:"ENVIRONMENT_NOT_READY",error:{code:"GUEST_NODE_TOOLCHAIN_NOT_BOUND"}};
    const timeoutMs=Math.max(1,Math.min(90000,bound.deadlineAtMs-Date.now()));
    const run=await createSandboxCommandCandidate({resolveQualifiedSupervisor:()=>backend})({shell:"powershell",command,cwd:".",timeoutMs},bound);
    if (run.status!=="COMPLETED" || run.cleanup?.verified!==true) return run;
    let report;
    try { report=JSON.parse(run.stdout); } catch { return reject("GUEST_NODE_REPORT_INVALID"); }
    if (report?.protocol!==1 || typeof report.success!=="boolean" || typeof report.timedOut!=="boolean" ||
        typeof report.syntaxError!=="boolean" || !balancedCounts(report.counts) || !report.byFile ||
        Object.keys(report.byFile).length!==contract.testFiles.length ||
        !contract.testFiles.every(f=>balancedCounts(report.byFile[f])) ||
        report.success!==(run.exitCode===0) || report.success && (report.counts.failed || report.counts.cancelled || report.timedOut || report.syntaxError))
      return reject("GUEST_NODE_REPORT_INVALID");
    const outcome=report.timedOut?"TEST_TIMEOUT":report.syntaxError?"SYNTAX_ERROR":!report.success?"FAIL":
      contract.testFiles.some(f=>!report.byFile[f]?.passed)?"NO_TESTS_EXECUTED":"PASS";
    const testExecution={outcome,exitCode:run.exitCode,counts:report.counts,byFile:report.byFile,inputHashes,
      testFiles:contract.testFiles,reporterHash};
    const result={status:outcome==="PASS"?"SUCCESS":"ERROR",metadata:{testExecution,cleanup:run.cleanup}};
    if (!testReceiptForTask({testContract:contract},result)) return reject("GUEST_NODE_REPORT_INVALID");
    if (outcome!=="PASS") result.error={code:"GUEST_TEST_"+outcome};
    return result;
  }};
}
module.exports={createAcpSandboxTool,guestTestToolchainBound};
