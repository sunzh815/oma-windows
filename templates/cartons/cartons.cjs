"use strict";
function cartonsFor(units, capacity) {
  return Math.ceil(units / capacity);
}
module.exports = { cartonsFor };
