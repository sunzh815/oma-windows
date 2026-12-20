"use strict";

const { parseReviewResponse } = require("./tool-free-review.js");

const DECISIONS = new Set(["ACCEPT", "REQUEST_FIX", "REJECT"]);

function recordOwnerDecision({ taskId, ownerId, reviewerId, reviewResponse, decision, rationale, decidedAt = new Date().toISOString() }) {
  if (typeof taskId !== "string" || !taskId.trim()) throw new TypeError("taskId is required");
  if (typeof ownerId !== "string" || !ownerId.trim()) throw new TypeError("ownerId is required");
  if (typeof reviewerId !== "string" || !reviewerId.trim() || reviewerId === ownerId) throw new TypeError("An independent reviewerId is required");
  const review = parseReviewResponse(reviewResponse);
  if (!review.valid) throw new TypeError(`A valid review response is required: ${review.errors.join(",")}`);
  if (!DECISIONS.has(decision)) throw new TypeError("decision must be ACCEPT, REQUEST_FIX, or REJECT");
  if (typeof rationale !== "string" || !rationale.trim()) throw new TypeError("A substantive owner rationale is required");
  return { taskId, ownerId, reviewerId, review: review.value, decision, rationale: rationale.trim(), decidedAt };
}

module.exports = { DECISIONS, recordOwnerDecision };
