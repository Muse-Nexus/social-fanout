// Preload for `mcpb pack`, used only by scripts/build-mcpb.mjs.
//
// The official CLI stamps every zip entry with `new Date()` and adds files in
// the order the filesystem lists them, so packing the same inputs twice gives
// different bytes, and different machines disagree. This pins the clock to
// SOURCE_DATE_EPOCH (in UTC, because zip times are local time) and sorts
// directory listings by code unit. Nothing else about the CLI changes.
"use strict";

const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const seconds = Number(process.env.SOURCE_DATE_EPOCH);
// Zip timestamps cannot represent anything before 1980-01-01.
if (!Number.isInteger(seconds) || seconds < 315532800) {
  throw new Error("SOURCE_DATE_EPOCH must be whole seconds on or after 1980-01-01.");
}
const pinnedMs = seconds * 1000;
process.env.TZ = "UTC";

const RealDate = Date;
function PinnedDate(...args) {
  if (!new.target) return new RealDate(pinnedMs).toString();
  return args.length === 0 ? new RealDate(pinnedMs) : Reflect.construct(RealDate, args, new.target);
}
PinnedDate.prototype = RealDate.prototype;
PinnedDate.now = () => pinnedMs;
PinnedDate.parse = RealDate.parse;
PinnedDate.UTC = RealDate.UTC;
globalThis.Date = PinnedDate;

function entryName(entry) {
  return typeof entry === "string" ? entry : String(entry.name ?? entry);
}
const readdirSync = fs.readdirSync;
fs.readdirSync = function sortedReaddirSync(...args) {
  return readdirSync.apply(this, args).slice().sort((a, b) => {
    const left = entryName(a);
    const right = entryName(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
};
// The CLI imports `readdirSync` as an ES module binding; publish the patch there too.
syncBuiltinESMExports();
