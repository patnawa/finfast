import test from "node:test";
import assert from "node:assert/strict";
import {
  estimateQuotationLineHeight,
  paginateQuotationLines,
} from "../src/quotation-pages.js";

const lines = (count, name = "ท่อ HDPE PE100 PN10") =>
  Array.from({ length: count }, (_, index) => ({ id: index + 1, name }));

test("short quotations remain on one A4 sheet", () => {
  const pages = paginateQuotationLines(lines(6));
  assert.equal(pages.length, 1);
  assert.equal(pages[0].isFirst, true);
  assert.equal(pages[0].isLast, true);
  assert.deepEqual(pages[0].lines.map((entry) => entry.lineNumber), [1, 2, 3, 4, 5, 6]);
});

test("long quotations reserve first and last page space without losing rows", () => {
  const pages = paginateQuotationLines(lines(45));
  assert.ok(pages.length >= 3);
  assert.equal(pages[0].isFirst, true);
  assert.equal(pages[0].isLast, false);
  assert.equal(pages.at(-1).isLast, true);
  assert.deepEqual(
    pages.flatMap((page) => page.lines.map((entry) => entry.lineNumber)),
    Array.from({ length: 45 }, (_, index) => index + 1),
  );
});

test("wrapped product descriptions consume more page space", () => {
  const shortHeight = estimateQuotationLineHeight({ name: "ข้องอ 90 องศา" });
  const longHeight = estimateQuotationLineHeight({ name: "ข้อต่อสำหรับงานติดตั้งพิเศษ".repeat(8) });
  assert.ok(longHeight > shortHeight);
  assert.ok(
    paginateQuotationLines(lines(12, "ข้อต่อสำหรับงานติดตั้งพิเศษ".repeat(8))).length >
      paginateQuotationLines(lines(12)).length,
  );
});
