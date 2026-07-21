const DESCRIPTION_CHARS_PER_LINE = 32;
const ROW_BASE_HEIGHT = 34;
const WRAPPED_LINE_HEIGHT = 19;

export const QUOTATION_PAGE_BUDGETS = Object.freeze({
  // A one-page document also contains customer details, totals and signatures.
  single: 360,
  // A multi-page first sheet keeps a generous clear area above its footer.
  first: 560,
  // Continuation sheets contain only the repeated company/table headers.
  continuation: 760,
  // The final sheet must leave room for remarks, totals and signatures.
  last: 430,
});

export const estimateQuotationLineHeight = (line) => {
  const description = String(line?.name || line?.description || "-").trim();
  const visualLines = Math.max(
    1,
    Math.ceil(description.length / DESCRIPTION_CHARS_PER_LINE),
  );
  return ROW_BASE_HEIGHT + (visualLines - 1) * WRAPPED_LINE_HEIGHT;
};

const heightBetween = (entries, start, end) =>
  entries
    .slice(start, end)
    .reduce((total, entry) => total + entry.estimatedHeight, 0);

const takeWithinBudget = (entries, start, end, budget) => {
  let cursor = start;
  let used = 0;
  while (cursor < end) {
    const nextHeight = entries[cursor].estimatedHeight;
    if (cursor > start && used + nextHeight > budget) break;
    used += nextHeight;
    cursor += 1;
  }
  return cursor;
};

const suffixStartWithinBudget = (entries, start, budget) => {
  let cursor = entries.length;
  let used = 0;
  while (cursor > start) {
    const nextHeight = entries[cursor - 1].estimatedHeight;
    if (cursor < entries.length && used + nextHeight > budget) break;
    used += nextHeight;
    cursor -= 1;
  }
  return cursor;
};

export function paginateQuotationLines(lines = [], budgetOverrides = {}) {
  const budgets = { ...QUOTATION_PAGE_BUDGETS, ...budgetOverrides };
  const entries = lines.map((line, index) => ({
    line,
    lineNumber: index + 1,
    estimatedHeight: estimateQuotationLineHeight(line),
  }));

  if (!entries.length) {
    return [{ pageNumber: 1, lines: [], isFirst: true, isLast: true }];
  }

  if (
    entries.length === 1 ||
    heightBetween(entries, 0, entries.length) <= budgets.single
  ) {
    return [{ pageNumber: 1, lines: entries, isFirst: true, isLast: true }];
  }

  const chunks = [];
  // A multi-page document always leaves at least one row for its final sheet.
  let cursor = takeWithinBudget(
    entries,
    0,
    entries.length - 1,
    budgets.first,
  );
  if (cursor === 0) cursor = 1;
  chunks.push(entries.slice(0, cursor));

  while (cursor < entries.length) {
    const remainingHeight = heightBetween(entries, cursor, entries.length);
    if (remainingHeight <= budgets.last) {
      chunks.push(entries.slice(cursor));
      break;
    }

    const finalPageStart = suffixStartWithinBudget(
      entries,
      cursor,
      budgets.last,
    );
    const beforeFinalHeight = heightBetween(entries, cursor, finalPageStart);
    if (finalPageStart > cursor && beforeFinalHeight <= budgets.continuation) {
      chunks.push(entries.slice(cursor, finalPageStart));
      chunks.push(entries.slice(finalPageStart));
      break;
    }

    let nextCursor = takeWithinBudget(
      entries,
      cursor,
      Math.max(cursor + 1, finalPageStart),
      budgets.continuation,
    );
    if (nextCursor === cursor) nextCursor = cursor + 1;
    chunks.push(entries.slice(cursor, nextCursor));
    cursor = nextCursor;
  }

  return chunks.map((pageLines, index) => ({
    pageNumber: index + 1,
    lines: pageLines,
    isFirst: index === 0,
    isLast: index === chunks.length - 1,
  }));
}
