"use strict";

const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");
const root=path.resolve(__dirname,"../../..");
const production=path.join(root,"agents/registry.json");
const files=["agy-acp-worker-features.json","agy-acp-scoped-read-route.json","agy-acp-runtime-rebind.json"];
function operationalRevision(registryPath) {
  if(typeof registryPath!=="string" || path.resolve(registryPath)!==production)return "";
  const h=createHash("sha256");
  for(const name of files) {
    try {h.update(name).update(fs.readFileSync(path.join(root,"work/approvals",name)));}
    catch(e){h.update(name).update(e.code??"UNREADABLE");}
  }
  return h.digest("hex");
}
module.exports={operationalRevision};
