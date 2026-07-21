import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";

const SHEET_PATH = "xl/worksheets/sheet1.xml";

// A4 portrait margins in inches, matching the PDF's 11mm page edges so the
// sheet has the same amount of paper to work with as the PDF renderer.
const MARGINS = {
  left: 0.43,
  right: 0.43,
  top: 0.55,
  bottom: 0.43,
  header: 0.2,
  footer: 0.2,
};

/**
 * Force the sheet to print exactly one page wide.
 *
 * Column widths are expressed in units of the default font's digit width, so
 * whether they fit A4 depends on font metrics we cannot measure at build time.
 * `fitToPage` hands that problem to Excel: it scales the sheet down until the
 * columns fit the page, however wide they turn out to be. write-excel-file does
 * not expose the option, so we patch the generated worksheet XML directly.
 *
 * Height is deliberately left unconstrained (`fitToHeight="0"`) so long
 * quotations keep flowing onto further pages at a readable scale.
 */
export const applyPrintFit = (bytes) => {
  const files = unzipSync(new Uint8Array(bytes));
  const sheet = files[SHEET_PATH];
  if (!sheet) return new Uint8Array(bytes);

  let xml = strFromU8(sheet);

  // `sheetPr` must be the worksheet's first child element.
  if (!xml.includes("<sheetPr")) {
    xml = xml.replace(
      /(<worksheet\b[^>]*>)/,
      '$1<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>',
    );
  }

  if (xml.includes("<pageSetup") && !xml.includes("fitToWidth")) {
    xml = xml.replace(/<pageSetup\b/, '<pageSetup fitToWidth="1" fitToHeight="0"');
  }

  const margins =
    `<pageMargins left="${MARGINS.left}" right="${MARGINS.right}"` +
    ` top="${MARGINS.top}" bottom="${MARGINS.bottom}"` +
    ` header="${MARGINS.header}" footer="${MARGINS.footer}"/>`;
  xml = xml.includes("<pageMargins")
    ? xml.replace(/<pageMargins\b[^>]*\/>/, margins)
    : xml.replace(/(<pageSetup\b)/, `${margins}$1`);

  files[SHEET_PATH] = strToU8(xml);
  return zipSync(files);
};
