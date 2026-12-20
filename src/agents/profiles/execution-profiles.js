"use strict";

const { evaluateCapability } = require("../capability/status.js");

const VALID_ROLES = new Set(["planner", "owner", "reviewer", "critic", "researcher"]);

function validateProfile(profile) {
  if (!profile || typeof profile.id !== "string" || !profile.id) throw new TypeError("Profile id is required");
  if (!Array.isArray(profile.requires)) throw new TypeError(`Profile ${profile.id} requires must be an array`);
  return profile;
}

function evaluateExecutionProfile(agent, profile, runtimeVersion) {
  validateProfile(profile);
  const missing = profile.requires.filter((capability) => !evaluateCapability(agent.capabilities?.[capability], capability, runtimeVersion).eligible);
  return { profileId: profile.id, status: missing.length === 0 ? "AVAILABLE" : "LOCKED", missingCapabilities: missing, permissions: profile.permissions || {} };
}

module.exports = { VALID_ROLES, evaluateExecutionProfile, validateProfile };
