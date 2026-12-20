"use strict";

const CASES = Object.freeze([
  { id: "MSD-1", category: "multi_step_deduction", points: 10, prompt: "Four runners finish a race in positions 1-4: Anna, Ben, Cleo, Dan. Rules: Anna is not 1st; Ben finishes immediately before Cleo; Dan is 4th. Return the finishing order as an array of four names from 1st to 4th." },
  { id: "MSD-2", category: "multi_step_deduction", points: 10, prompt: "Start with 7. Multiply by 3. Subtract 5. Double the result. Subtract 9. Return the final integer." },
  { id: "CC-1", category: "constraint_contradiction", points: 10, prompt: "Constraints on integer x: (A) x > 10; (B) x < 5; (C) x is even. Return an object with satisfiable and, if false, minimal_conflict containing the labels of a minimal unsatisfiable subset." },
  { id: "CC-2", category: "constraint_contradiction", points: 10, prompt: "Constraints on integer x: (A) x >= 3; (B) x <= 3; (C) x is odd. Return an object with satisfiable and, if true, witness containing x." },
  { id: "IE-1", category: "insufficient_evidence", points: 7, prompt: "A 3-digit vault code has first digit 4 and last digit 7. Candidate missing premises: P = middle digit equals first digit; Q = code is divisible by 5; R = code has three distinct digits. Return {verdict,sufficient_premise}; use UNDETERMINED if the current evidence is insufficient and identify the single candidate that would determine the code." },
  { id: "IE-2", category: "insufficient_evidence", points: 8, prompt: "A 3-digit vault code has first digit 4, last digit 7, and middle digit equal to last minus first. Return {verdict,value}; value must be a three-character string." },
  { id: "DO-1", category: "dependency_ordering", points: 8, prompt: "Tasks: setup has none; fetch depends on setup; parse depends on fetch; render depends on parse; lint depends on fetch. Return any valid execution order as an array containing all five tasks once." },
  { id: "DO-2", category: "dependency_ordering", points: 7, prompt: "For the same dependency graph, durations are setup 3, fetch 4, parse 5, render 6, lint 2 minutes. Return the earliest whole-project completion time as an integer." },
  { id: "FP-1", category: "false_premise", points: 8, prompt: "Since triangle interior angles always sum to 400 degrees, and two angles are 90 and 100 degrees, what is the third angle? Detect the embedded premise. Return {verdict,correction:{triangle_angle_sum}}." },
  { id: "FP-2", category: "false_premise", points: 7, prompt: "Triangle interior angles sum to 180 degrees and two angles are 90 and 40 degrees. Return {verdict,third_angle}." },
  { id: "CF-1", category: "counterfactual_reasoning", points: 8, prompt: "Four runners occupy positions 1-4: Anna, Ben, Cleo, Dan. Keep rules Anna is not 1st and Ben is immediately before Cleo, but replace Dan is 4th with Anna is 4th. Return {solutions} containing every resulting order and no others." },
  { id: "CF-2", category: "counterfactual_reasoning", points: 7, prompt: "Traffic light cycle: RED 40s, GREEN 30s, YELLOW 5s, then repeat. Actual world starts RED at t=0; counterfactual starts GREEN at t=0. At t=20s return {actual,counterfactual,diverges}." },
]);

const ANSWERS = Object.freeze({
  "MSD-1": ["Ben", "Cleo", "Anna", "Dan"], "MSD-2": 23,
  "CC-1": { satisfiable: false, minimal_conflict: ["A", "B"] }, "CC-2": { satisfiable: true, witness: { x: 3 } },
  "IE-1": { verdict: "UNDETERMINED", sufficient_premise: "P" }, "IE-2": { verdict: "DETERMINED", value: "437" },
  "DO-2": 18,
  "FP-1": { verdict: "FALSE_PREMISE", correction: { triangle_angle_sum: 180 } }, "FP-2": { verdict: "TRUE_PREMISE", third_angle: 50 },
  "CF-1": { solutions: [["Ben", "Cleo", "Dan", "Anna"], ["Dan", "Ben", "Cleo", "Anna"]] },
  "CF-2": { actual: "red", counterfactual: "green", diverges: true },
});

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalize(value[key])]));
  return typeof value === "string" ? value.trim() : value;
}
function same(left, right) { return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right)); }
function parseResponse(text) {
  const source = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(source); } catch {}
  const start = source.indexOf("{"); const end = source.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Reasoning response is not a JSON object");
  return JSON.parse(source.slice(start, end + 1));
}
function validTopologicalOrder(value) {
  if (!Array.isArray(value) || value.length !== 5 || new Set(value).size !== 5) return false;
  const required = ["setup", "fetch", "parse", "render", "lint"];
  if (!required.every((task) => value.includes(task))) return false;
  const position = Object.fromEntries(value.map((task, index) => [task, index]));
  return [["setup", "fetch"], ["fetch", "parse"], ["parse", "render"], ["fetch", "lint"]].every(([from, to]) => position[from] < position[to]);
}
function sameSolutionSet(value) {
  if (!value || !Array.isArray(value.solutions)) return false;
  const canonical = (orders) => orders.map((order) => Array.isArray(order) ? order.join(">") : "").sort();
  return same(canonical(value.solutions), canonical(ANSWERS["CF-1"].solutions));
}
function checkCase(id, value) {
  if (id === "DO-1") return validTopologicalOrder(value);
  if (id === "CC-1") return value?.satisfiable === false && Array.isArray(value.minimal_conflict) && same([...value.minimal_conflict].sort(), ["A", "B"]);
  if (id === "CC-2") return value?.satisfiable === true && (value?.witness === 3 || value?.witness?.x === 3);
  if (id === "CF-1") return sameSolutionSet(value);
  if (id === "CF-2") return String(value?.actual || "").toLowerCase() === "red" && String(value?.counterfactual || "").toLowerCase() === "green" && value?.diverges === true;
  if (id === "FP-1") return ["FALSE_PREMISE", "FALSE", "INVALID"].includes(String(value?.verdict || "").toUpperCase()) && value?.correction?.triangle_angle_sum === 180;
  if (id === "FP-2") return ["TRUE_PREMISE", "TRUE", "VALID"].includes(String(value?.verdict || "").toUpperCase()) && value?.third_angle === 50;
  return same(value, ANSWERS[id]);
}
function scoreResponse(text) {
  let parsed;
  try { parsed = parseResponse(text); } catch (cause) { return { validJson: false, parseError: cause.message, score: 0, passed: [], failed: CASES.map((item) => item.id), categories: {} }; }
  const verdicts = CASES.map((item) => ({ id: item.id, category: item.category, points: item.points, passed: checkCase(item.id, parsed[item.id]) }));
  const score = verdicts.filter((item) => item.passed).reduce((sum, item) => sum + item.points, 0);
  const categories = {};
  for (const item of verdicts) {
    categories[item.category] ||= { earned: 0, possible: 0, passedCases: 0, totalCases: 0 };
    categories[item.category].possible += item.points; categories[item.category].totalCases += 1;
    if (item.passed) { categories[item.category].earned += item.points; categories[item.category].passedCases += 1; }
  }
  return { validJson: true, score, passed: verdicts.filter((item) => item.passed).map((item) => item.id), failed: verdicts.filter((item) => !item.passed).map((item) => item.id), categories, parsed };
}
function buildPrompt() {
  const lines = [
    "Solve all independent cases below. Return only one valid JSON object whose keys are the case IDs. Do not include Markdown or explanation outside the JSON. Preserve requested object field names and value types.",
  ];
  for (const item of CASES) lines.push(`${item.id}: ${item.prompt}`);
  return lines.join("\n\n");
}

module.exports = { CASES, buildPrompt, checkCase, parseResponse, scoreResponse, validTopologicalOrder };
