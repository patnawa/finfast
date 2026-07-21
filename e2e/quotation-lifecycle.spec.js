import { expect, test } from "@playwright/test";

const initialPassword = process.env.E2E_ADMIN_PASSWORD || "CiAdminStart!2026";
const changedPassword = process.env.E2E_CHANGED_PASSWORD || "CiAdminChanged!2026";

const expectOkJson = async (response) => {
  const body = await response.json();
  expect(response.ok(), body.message || JSON.stringify(body)).toBeTruthy();
  return body;
};

test("admin can sign in, create, approve, and prepare PDF/Excel downloads", async ({ page, playwright }) => {
  await page.goto("/");
  await page.getByLabel("ชื่อผู้ใช้").fill("admin");
  await page.getByLabel("รหัสผ่าน").fill(initialPassword);
  await page.getByRole("button", { name: "เข้าสู่ระบบ" }).click();

  await expect(page.getByRole("heading", { name: "ตั้งรหัสผ่านใหม่ก่อนใช้งาน" })).toBeVisible();
  const passwordModal = page.locator(".password-modal");
  const passwordFields = passwordModal.locator('input[type="password"]');
  await passwordFields.nth(0).fill(initialPassword);
  await passwordFields.nth(1).fill(changedPassword);
  await passwordFields.nth(2).fill(changedPassword);
  await passwordModal.getByRole("button", { name: "เปลี่ยนรหัสผ่าน" }).click();
  await expect(passwordModal).toBeHidden();
  await expect(page.locator(".app-shell")).toBeVisible();

  const issuers = await expectOkJson(await page.request.get("/api/issuer-companies"));
  const products = await expectOkJson(await page.request.get("/api/products?limit=1"));
  const customers = await expectOkJson(await page.request.get("/api/customers?limit=1"));
  expect(issuers.data.length).toBeGreaterThan(0);
  expect(products.data.length).toBeGreaterThan(0);
  expect(customers.data.length).toBeGreaterThan(0);

  const suffix = Date.now().toString(36);
  const managerPassword = `Manager-${suffix}!`;
  const manager = await expectOkJson(await page.request.post("/api/users", { data: {
    displayName: "CI Approver",
    username: `ci-approver-${suffix}`,
    role: "manager",
    initialPassword: managerPassword,
    canApproveQuotations: true,
    approvalLimit: 1_000_000,
  } }));

  const today = new Date().toISOString().slice(0, 10);
  const quotation = await expectOkJson(await page.request.post("/api/quotations", { data: {
    issuerCompanyId: issuers.data[0].id,
    customer: { id: customers.data[0].id, name: customers.data[0].name },
    quoteDate: today,
    validityDays: 7,
    taxRate: 7,
    lines: [{
      productId: products.data[0].id,
      sku: products.data[0].sku,
      description: products.data[0].name,
      quantity: 2,
      unit: products.data[0].unit,
      unitPrice: products.data[0].price,
      discountPercent: 0,
    }],
  } }));
  const submitted = await expectOkJson(await page.request.post(`/api/quotations/${quotation.data.id}/submit`));
  expect(submitted.data.status).toBe("pending_approval");

  const managerRequest = await playwright.request.newContext({ baseURL: process.env.E2E_BASE_URL || "http://127.0.0.1:5000" });
  await expectOkJson(await managerRequest.post("/api/auth/login", { data: {
    companyCode: "FINFAST",
    username: manager.data.username,
    password: managerPassword,
  } }));
  const approved = await expectOkJson(await managerRequest.post(`/api/quotations/${quotation.data.id}/approval-decisions`, { data: {
    decision: "approved",
    note: "CI lifecycle approval",
  } }));
  expect(approved.data.status).toBe("approved");
  await managerRequest.dispose();

  const history = await expectOkJson(await page.request.get(`/api/quotations/${quotation.data.id}/history`));
  expect(history.data.approvals[0].decision).toBe("approved");

  const pdf = Buffer.from("%PDF-1.4\n%%EOF").toString("base64");
  const pdfDownload = await expectOkJson(await page.request.post("/api/pdf-downloads", { data: { filename: quotation.data.number, base64: pdf } }));
  const pdfResponse = await page.request.get(pdfDownload.data.url);
  expect(pdfResponse.headers()["content-type"]).toContain("application/pdf");

  const xlsx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]).toString("base64");
  const excelDownload = await expectOkJson(await page.request.post("/api/xlsx-downloads", { data: { filename: quotation.data.number, base64: xlsx } }));
  const excelResponse = await page.request.get(excelDownload.data.url);
  expect(excelResponse.headers()["content-type"]).toContain("spreadsheetml");
});
