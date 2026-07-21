import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  Download,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  Info,
  PackageCheck,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  UploadCloud,
  Zap,
} from "lucide-react";
import {
  firstSheetMatrix,
  normalizeProductRows,
  parseCsv,
  parseTextProductLines,
} from "../import-utils";

export default function ImportCenter({ onImport, notify, backendOnline, catalog }) {
  const REVIEW_PAGE_SIZE = 50;
  const [dragging, setDragging] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState(null);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);
  const [reviewPage, setReviewPage] = useState(0);
  const fileRef = useRef();
  const existingSkus = useMemo(
    () => new Set(catalog.map((item) => String(item.sku || "").toUpperCase())),
    [catalog],
  );
  const currentPdfCount = useMemo(
    () => catalog.filter((item) => item.sourceDocument === "newPrice.pdf").length,
    [catalog],
  );
  const duplicateSkus = useMemo(() => {
    const counts = new Map();
    for (const product of result?.products || []) {
      const sku = String(product.sku || "").trim().toUpperCase();
      if (sku) counts.set(sku, (counts.get(sku) || 0) + 1);
    }
    return new Set(
      [...counts.entries()].filter(([, count]) => count > 1).map(([sku]) => sku),
    );
  }, [result?.products]);
  const invalidRows = (result?.products || []).filter(
    (product) =>
      !String(product.sku || "").trim() ||
      !String(product.name || "").trim() ||
      !String(product.unit || "").trim() ||
      ((product.price !== "" && product.price !== null && product.price !== undefined) &&
        (!Number.isFinite(Number(product.price)) || Number(product.price) < 0)),
  ).length;
  const reviewPageCount = Math.max(
    1,
    Math.ceil((result?.products?.length || 0) / REVIEW_PAGE_SIZE),
  );
  const reviewStart = reviewPage * REVIEW_PAGE_SIZE;
  const visibleReviewProducts = (result?.products || []).slice(
    reviewStart,
    reviewStart + REVIEW_PAGE_SIZE,
  );

  useEffect(() => {
    setReviewPage((current) => Math.min(current, reviewPageCount - 1));
  }, [reviewPageCount]);

  const handleFile = async (file) => {
    if (!file) return;
    setProcessing(true);
    setResult(null);
    setReviewConfirmed(false);
    setReviewPage(0);
    try {
      if (file.size > 25 * 1024 * 1024)
        throw new Error("ไฟล์มีขนาดเกิน 25 MB กรุณาลดขนาดไฟล์แล้วลองใหม่");
      const ext = file.name.split(".").pop().toLowerCase();
      const buffer = await file.arrayBuffer();
      if (ext === "xlsx") {
        const { default: readXlsxFile } =
          await import("read-excel-file/browser");
        const workbookData = await readXlsxFile(file);
        const matrix = firstSheetMatrix(workbookData);
        if (!matrix.length) throw new Error("ไม่พบชีตข้อมูลในไฟล์ Excel");
        const headers = matrix[0].map((value) => String(value ?? "").trim());
        const rows = matrix
          .slice(1)
          .map((values) =>
            Object.fromEntries(
              headers.map((header, index) => [header, values[index] ?? ""]),
            ),
          )
          .filter((row) => Object.values(row).some((value) => value !== ""));
        const products = normalizeProductRows(rows);
        if (!products.length)
          throw new Error(
            "ไม่พบรายการที่พร้อมนำเข้า กรุณากรอกอย่างน้อยคอลัมน์ Name ในชีต Products",
          );
        setResult({
          file: file.name,
          type: "XLSX",
          pages: 1,
          products,
          message: `อ่าน ${rows.length} แถวจากชีตแรก`,
        });
      } else if (ext === "csv") {
        const rows = parseCsv(new TextDecoder("utf-8").decode(buffer));
        const products = normalizeProductRows(rows);
        if (!products.length)
          throw new Error(
            "ไม่พบรายการที่พร้อมนำเข้า กรุณาตรวจหัวคอลัมน์และข้อมูลราคา",
          );
        setResult({
          file: file.name,
          type: "CSV",
          pages: 1,
          products,
          message: `อ่านข้อมูล ${rows.length} แถว`,
        });
      } else if (ext === "docx") {
        const { default: mammoth } = await import("mammoth");
        const data = await mammoth.extractRawText({ arrayBuffer: buffer });
        const rows = data.value
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        const products = parseTextProductLines(rows, "DOC");
        if (!products.length)
          throw new Error("ไม่พบรายการสินค้าที่ลงท้ายด้วยราคาในไฟล์ Word");
        setResult({
          file: file.name,
          type: "WORD",
          pages: 1,
          products,
          message: `อ่านข้อความ ${rows.length} บรรทัด พบรายการพร้อมราคา ${products.length} รายการ`,
        });
      } else if (ext === "pdf") {
        const pdfjsLib = await import("pdfjs-dist");
        const { default: pdfWorker } =
          await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
        pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;
        const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
        let textItems = 0;
        for (let page = 1; page <= pdf.numPages; page++) {
          const content = await (await pdf.getPage(page)).getTextContent();
          textItems += content.items.length;
        }
        const isCurrentPriceList = file.name.toLowerCase() === "newprice.pdf";
        setResult({
          file: file.name,
          type: "PDF",
          pages: pdf.numPages,
          products: [],
          current: isCurrentPriceList,
          message: `อ่านครบ ${pdf.numPages} หน้า พบข้อมูลข้อความ ${textItems.toLocaleString("th-TH")} จุด (พรีวิวเท่านั้น)`,
        });
      } else throw new Error("รองรับเฉพาะ PDF, Excel, CSV และ Word (.docx)");
    } catch (error) {
      notify(error.message || "ไม่สามารถอ่านไฟล์นี้ได้");
    } finally {
      setProcessing(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const confirm = async () => {
    if (!result?.products?.length)
      return notify(
        result?.current
          ? `Price list ชุดนี้ถูกนำเข้าในระบบแล้ว ${currentPdfCount.toLocaleString("th-TH")} SKU`
          : "ไฟล์ PDF ต้องตรวจ mapping ตารางก่อนบันทึก",
      );
    if (!backendOnline)
      return notify("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนนำเข้าสินค้า");
    if (invalidRows)
      return notify(`กรุณาแก้ข้อมูลที่ไม่ครบ ${invalidRows} รายการ`);
    if (duplicateSkus.size)
      return notify("พบ SKU ซ้ำในไฟล์ กรุณาแก้ไขก่อนนำเข้า");
    if (!reviewConfirmed)
      return notify("กรุณายืนยันว่าตรวจสอบตัวอย่างข้อมูลแล้ว");
    setImporting(true);
    try {
      await onImport(result.products);
      setResult((current) => ({ ...current, imported: true }));
    } catch (error) {
      notify(error.message || "ไม่สามารถบันทึกราคาลงฐานข้อมูลได้");
    } finally {
      setImporting(false);
    }
  };
  const updateProduct = (index, field, value) => {
    setResult((current) => ({
      ...current,
      products: current.products.map((product, productIndex) =>
        productIndex === index ? { ...product, [field]: value } : product,
      ),
    }));
    setReviewConfirmed(false);
  };
  const removeProduct = (index) => {
    setResult((current) => ({
      ...current,
      products: current.products.filter((_, productIndex) => productIndex !== index),
    }));
    setReviewConfirmed(false);
  };

  return (
    <div className="import-page page-stack">
      <section className="import-hero">
        <div className="import-hero-icon">
          <UploadCloud size={32} />
        </div>
        <div>
          <span className="eyebrow dark">
            <Zap size={14} />
            SMART IMPORT
          </span>
          <h2>อัปเดตราคา โดยไม่ต้องคีย์ใหม่</h2>
          <p>
            นำเข้าคลังจาก Excel, CSV และ Word; PDF รองรับการอ่านตรวจสอบเท่านั้น
            เพื่อป้องกันการจับตารางคลาดเคลื่อน
          </p>
        </div>
        <div className="format-pills">
          <span className="pdf">PDF PREVIEW</span>
          <span className="excel">XLSX</span>
          <span className="csv">CSV</span>
          <span className="word">DOCX</span>
        </div>
      </section>
      <div className="import-layout">
        <section className="panel upload-panel">
          <div className="panel-head">
            <div>
              <h3>นำเข้าไฟล์ราคา</h3>
              <p>ขนาดไฟล์สูงสุด 25 MB ต่อไฟล์</p>
            </div>
            <span className="secure-pill">
              <CheckCircle2 size={15} />
              ประมวลผลในอุปกรณ์
            </span>
          </div>
          <div
            className={`drop-zone ${dragging ? "dragging" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              handleFile(e.dataTransfer.files[0]);
            }}
            onClick={() => fileRef.current.click()}
          >
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,.xlsx,.csv,.docx"
              hidden
              onChange={(e) => handleFile(e.target.files[0])}
            />
            {processing ? (
              <>
                <div className="spinner" />
                <h3>กำลังอ่านและวิเคราะห์ไฟล์...</h3>
                <p>กรุณารอสักครู่ ระบบกำลังตรวจโครงสร้างตาราง</p>
              </>
            ) : (
              <>
                <div className="drop-icon">
                  <UploadCloud size={29} />
                </div>
                <h3>ลากไฟล์มาวางที่นี่</h3>
                <p>
                  หรือ <strong>เลือกไฟล์จากเครื่อง</strong>
                </p>
                <small>นำเข้า XLSX · CSV · DOCX | อ่านตรวจสอบ PDF</small>
              </>
            )}
          </div>
          {result && (
            <div className="import-result">
              <div className="result-file">
                <span className={`file-format ${result.type.toLowerCase()}`}>
                  <FileCheck2 size={22} />
                </span>
                <div>
                  <strong>{result.file}</strong>
                  <p>{result.message}</p>
                </div>
                <span className="read-badge">
                  <Check size={14} />
                  อ่านสำเร็จ
                </span>
              </div>
              <div className="result-stats">
                <div>
                  <strong>{result.pages}</strong>
                  <span>{result.type === "PDF" ? "หน้า" : "ชีต"}</span>
                </div>
                <div>
                  <strong>
                    {result.products.length || (result.current ? catalog.length : "-")}
                  </strong>
                  <span>สินค้าพร้อมนำเข้า</span>
                </div>
                <div>
                  <strong>
                    {result.current
                      ? "100%"
                      : result.products.length
                        ? invalidRows || duplicateSkus.size
                          ? "ต้องแก้ไข"
                          : "ข้อมูลครบ"
                        : "รอตรวจ"}
                  </strong>
                  <span>ความพร้อม</span>
                </div>
              </div>
              <div className="mapping-note">
                <Info size={18} />
                <div>
                  <strong>
                    {result.current
                      ? "Price list นี้อยู่ในระบบแล้ว"
                      : result.products.length
                        ? "ตรวจพบคอลัมน์อัตโนมัติ"
                        : "ต้องกำหนดคอลัมน์ราคา"}
                  </strong>
                  <p>
                    {result.current
                      ? `ข้อมูลจาก newPrice.pdf ครบ 12 หน้า ถูกแปลงเป็น ${currentPdfCount.toLocaleString("th-TH")} SKU แล้ว`
                      : result.products.length
                        ? "ระบบจับคู่ ชื่อสินค้า, SKU, ราคา และหน่วยให้แล้ว กรุณาตรวจสอบก่อนบันทึก"
                        : "PDF รูปแบบใหม่ควรตรวจตัวอย่างตารางและจับคู่คอลัมน์ก่อนเพิ่มเข้าคลัง"}
                  </p>
                </div>
              </div>
              {!!result.products.length && (
                <div className="import-review">
                  <div className="import-review-head">
                    <div>
                      <strong>ตรวจสอบและแก้ไขก่อนบันทึก</strong>
                      <p>
                        {existingSkus.size
                          ? `${result.products.filter((item) => existingSkus.has(String(item.sku || "").toUpperCase())).length} SKU จะอัปเดตข้อมูลเดิม ที่เหลือเป็นสินค้าใหม่`
                          : "ตรวจ SKU ชื่อ หน่วย และราคาให้ครบถ้วน"}
                      </p>
                    </div>
                    {(invalidRows > 0 || duplicateSkus.size > 0) && (
                      <span className="review-error">
                        {invalidRows > 0 ? `${invalidRows} แถวข้อมูลไม่ครบ` : ""}
                        {invalidRows > 0 && duplicateSkus.size > 0 ? " · " : ""}
                        {duplicateSkus.size > 0
                          ? `${duplicateSkus.size} SKU ซ้ำ`
                          : ""}
                      </span>
                    )}
                  </div>
                  <div className="import-review-table-wrap">
                    <table className="import-review-table">
                      <thead>
                        <tr>
                          <th>สถานะ</th>
                          <th>SKU</th>
                          <th>ชื่อสินค้า</th>
                          <th>หน่วย</th>
                          <th>ราคา</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {visibleReviewProducts.map((product, visibleIndex) => {
                          const index = reviewStart + visibleIndex;
                          const normalizedSku = String(product.sku || "")
                            .trim()
                            .toUpperCase();
                          const duplicate = duplicateSkus.has(normalizedSku);
                          return (
                            <tr key={index} className={duplicate ? "invalid" : ""}>
                              <td data-label="สถานะ">
                                <span className={existingSkus.has(normalizedSku) ? "update-badge" : "new-badge"}>
                                  {duplicate
                                    ? "SKU ซ้ำ"
                                    : existingSkus.has(normalizedSku)
                                      ? "อัปเดต"
                                      : "สินค้าใหม่"}
                                </span>
                              </td>
                              <td data-label="SKU">
                                <input
                                  value={product.sku || ""}
                                  onChange={(event) => updateProduct(index, "sku", event.target.value)}
                                  aria-label={`SKU แถว ${index + 1}`}
                                />
                              </td>
                              <td data-label="ชื่อสินค้า">
                                <input
                                  value={product.name || ""}
                                  onChange={(event) => updateProduct(index, "name", event.target.value)}
                                  aria-label={`ชื่อสินค้าแถว ${index + 1}`}
                                />
                              </td>
                              <td data-label="หน่วย">
                                <input
                                  value={product.unit || ""}
                                  onChange={(event) => updateProduct(index, "unit", event.target.value)}
                                  aria-label={`หน่วยแถว ${index + 1}`}
                                />
                              </td>
                              <td data-label="ราคา">
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={product.price ?? ""}
                                  onChange={(event) => updateProduct(index, "price", event.target.value)}
                                  aria-label={`ราคาแถว ${index + 1}`}
                                />
                              </td>
                              <td data-label="ลบ">
                                <button
                                  type="button"
                                  className="icon-button danger"
                                  onClick={() => removeProduct(index)}
                                  aria-label={`ลบสินค้าแถว ${index + 1}`}
                                >
                                  <Trash2 size={16} />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {reviewPageCount > 1 && (
                    <div className="import-review-pager">
                      <button
                        type="button"
                        className="secondary-button compact"
                        disabled={reviewPage === 0}
                        onClick={() => setReviewPage((pageNumber) => pageNumber - 1)}
                      >
                        ก่อนหน้า
                      </button>
                      <span>
                        หน้า {(reviewPage + 1).toLocaleString("th-TH")} /{" "}
                        {reviewPageCount.toLocaleString("th-TH")} · แถว{" "}
                        {(reviewStart + 1).toLocaleString("th-TH")}-
                        {Math.min(
                          reviewStart + REVIEW_PAGE_SIZE,
                          result.products.length,
                        ).toLocaleString("th-TH")}
                      </span>
                      <button
                        type="button"
                        className="secondary-button compact"
                        disabled={reviewPage >= reviewPageCount - 1}
                        onClick={() => setReviewPage((pageNumber) => pageNumber + 1)}
                      >
                        ถัดไป
                      </button>
                    </div>
                  )}
                  <label className="import-review-confirm">
                    <input
                      type="checkbox"
                      checked={reviewConfirmed}
                      onChange={(event) => setReviewConfirmed(event.target.checked)}
                    />
                    <span>ฉันตรวจสอบ SKU ชื่อ หน่วย และราคาทุกรายการแล้ว</span>
                  </label>
                </div>
              )}
              <button
                className="primary-button full"
                disabled={
                  result.imported ||
                  importing ||
                  !backendOnline ||
                  (!!result.products.length &&
                    (!reviewConfirmed || invalidRows > 0 || duplicateSkus.size > 0))
                }
                onClick={confirm}
              >
                {result.imported ? (
                  <>
                    <Check size={18} />
                    นำเข้าแล้ว
                  </>
                ) : importing ? (
                  <>
                    <RefreshCw className="spin-icon" size={18} />
                    กำลังบันทึกลงฐานข้อมูล...
                  </>
                ) : (
                  <>
                    <PackageCheck size={18} />
                    {result.current
                      ? "ใช้ข้อมูลที่มีอยู่"
                      : `ยืนยันนำเข้า ${result.products.length || ""} รายการ`}
                  </>
                )}
              </button>
            </div>
          )}
        </section>
        <aside className="import-guide page-stack">
          <section className="panel">
            <div className="panel-head">
              <div>
                <h3>ขั้นตอนการนำเข้า</h3>
                <p>ตรวจสอบได้ก่อนบันทึกจริง</p>
              </div>
            </div>
            <ol className="import-steps">
              <li className="done">
                <span>
                  <UploadCloud size={17} />
                </span>
                <div>
                  <strong>อัปโหลดไฟล์</strong>
                  <p>Excel, CSV, Word หรือ PDF สำหรับพรีวิว</p>
                </div>
              </li>
              <li>
                <span>
                  <SlidersHorizontal size={17} />
                </span>
                <div>
                  <strong>จับคู่คอลัมน์</strong>
                  <p>ชื่อสินค้า ขนาด หน่วย และราคา</p>
                </div>
              </li>
              <li>
                <span>
                  <Eye size={17} />
                </span>
                <div>
                  <strong>ตรวจสอบตัวอย่าง</strong>
                  <p>แก้ไขข้อมูลผิดปกติก่อนบันทึก</p>
                </div>
              </li>
              <li>
                <span>
                  <PackageCheck size={17} />
                </span>
                <div>
                  <strong>เพิ่มเข้าคลัง</strong>
                  <p>เฉพาะ Excel, CSV และ Word ที่ตรวจสอบแล้ว</p>
                </div>
              </li>
            </ol>
          </section>
          <section className="panel template-card">
            <div className="template-icon">
              <FileSpreadsheet size={24} />
            </div>
            <div>
              <h3>ใช้เทมเพลต Excel</h3>
              <p>
                หัวตารางมาตรฐานพร้อม SAP Item Code และความหนา
                รองรับการอัปเดตราคาเดิมด้วย SKU
              </p>
              <a href="/templates/Finfast_Product_Import_Template.xlsx" download>
                <Download size={16} />
                ดาวน์โหลดเทมเพลต Excel
              </a>
            </div>
          </section>
          <section className="source-card">
            <FileText size={20} />
            <div>
              <strong>ข้อมูลปัจจุบัน</strong>
              <p>newPrice.pdf · 12 หน้า · {currentPdfCount.toLocaleString("th-TH")} SKU</p>
            </div>
            <span>พร้อมใช้</span>
          </section>
        </aside>
      </div>
    </div>
  );
}
