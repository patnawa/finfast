// e-Tax Invoice XML (Thai Revenue Department / ETDA electronic tax invoice).
// Produces a structured XML document carrying the mandatory tax-invoice fields.
// This is the DOCUMENT payload only — going live with the RD/ETDA e-Tax system
// additionally requires a registered digital certificate and submission to the
// RD gateway, which is credential-gated. The XML here is generated and testable.
const esc = value => String(value ?? '').replace(/[<>&'"]/g, character => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[character]))

export const buildEtaxInvoiceXml = (invoice) => {
  const s = invoice.seller || {}
  const b = invoice.buyer || {}
  const lines = (invoice.lines || []).map((line, index) => `
    <Line>
      <Number>${index + 1}</Number>
      <Description>${esc(line.description)}</Description>
      <Quantity>${esc(line.quantity)}</Quantity>
      <UnitPrice>${esc(line.unitPrice)}</UnitPrice>
      <Amount>${esc(line.amount)}</Amount>
    </Line>`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<TaxInvoice xmlns="urn:etda:uncefact:data:standard:TaxInvoice:2">
  <DocumentType>388</DocumentType>
  <Number>${esc(invoice.number)}</Number>
  <IssueDate>${esc(invoice.date)}</IssueDate>
  <Currency>THB</Currency>
  <Seller>
    <Name>${esc(s.name)}</Name>
    <TaxID>${esc(s.taxId)}</TaxID>
    <BranchID>${esc(s.branchId || '00000')}</BranchID>
    <Address>${esc(s.address)}</Address>
  </Seller>
  <Buyer>
    <Name>${esc(b.name)}</Name>
    <TaxID>${esc(b.taxId)}</TaxID>
    <Address>${esc(b.address)}</Address>
  </Buyer>
  <Lines>${lines}
  </Lines>
  <Summary>
    <LineTotalAmount>${esc(invoice.subtotal)}</LineTotalAmount>
    <AllowanceTotalAmount>${esc(invoice.discountTotal ?? '0.00')}</AllowanceTotalAmount>
    <TaxBasisTotalAmount>${esc(invoice.taxBase)}</TaxBasisTotalAmount>
    <TaxRate>${esc(invoice.taxRate)}</TaxRate>
    <TaxTotalAmount>${esc(invoice.taxTotal)}</TaxTotalAmount>
    <GrandTotalAmount>${esc(invoice.grandTotal)}</GrandTotalAmount>
  </Summary>
</TaxInvoice>`
}
