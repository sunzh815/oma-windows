"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {cartonsFor}=require("./cartons.cjs");
test("pack 0 units at 12 each",()=>assert.equal(cartonsFor(0,12),0));
test("pack 1 units at 12 each",()=>assert.equal(cartonsFor(1,12),1));
test("pack 24 units at 12 each",()=>assert.equal(cartonsFor(24,12),2));
test("pack 25 units at 12 each",()=>assert.equal(cartonsFor(25,12),3));
test("pack 14 units at 5 each",()=>assert.equal(cartonsFor(14,5),3));
