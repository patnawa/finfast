"""Extract the supplied SPP price list into the web application's catalog.

The source remains newPrice.pdf. Re-run this script after replacing the PDF with
another price-list revision that uses the same tabular layout. Table combinations
shown with a dash are retained as products with no price instead of being dropped.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import fitz
from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
PDF_PATH = ROOT / "newPrice.pdf"
DATA_PATH = ROOT / "src" / "data" / "catalog.json"
PIPE_DATA_PATH = ROOT / "src" / "data" / "pipe-catalog.json"
ASSET_PATH = ROOT / "public" / "assets" / "products"


PAGE_FAMILIES = {
    0: [("ท่อ HDPE PE80", "ท่อ HDPE", "เมตร", 0)],
    1: [("ท่อ HDPE PE100", "ท่อ HDPE", "เมตร", 0)],
    2: [("ท่อ HDPE ผนัง 2 ชั้น", "ท่อ HDPE", "เมตร", 0)],
    3: [("ข้องอ 45° และ 60°", "ข้อต่อ HDPE", "ชิ้น", 0)],
    4: [("ข้องอ 90°", "ข้อต่อ HDPE", "ชิ้น", 0)],
    5: [("สามทางตรง", "ข้อต่อ HDPE", "ชิ้น", 0)],
    6: [("สามทางวาย 45°", "ข้อต่อ HDPE", "ชิ้น", 0)],
    7: [("สามทางทีวาย", "ข้อต่อ HDPE", "ชิ้น", 0)],
    8: [("ข้อลด", "ข้อต่อ HDPE", "ชิ้น", 0), ("ข้อลด", "ข้อต่อ HDPE", "ชิ้น", 1)],
    9: [("สามทางลด", "ข้อต่อ HDPE", "ชิ้น", 0), ("สามทางลด", "ข้อต่อ HDPE", "ชิ้น", 1)],
    10: [("ท่อต่อ HDPE สำหรับ Repair Clamp", "อุปกรณ์ซ่อมท่อ", "ชุด", 0), ("สตับเอ็น", "ข้อต่อ HDPE", "ชิ้น", 1)],
    11: [("ชุดเดี่ยวแบบข้างเดียว (เหล็กเหนียว MS)", "ชุดข้อต่อ", "ชุด", 0), ("ชุดคู่แบบชุด (เหล็กเหนียว MS)", "ชุดข้อต่อ", "ชุด", 1)],
}


IMAGE_NAMES = {
    "ท่อ HDPE PE80": "pe80.png",
    "ท่อ HDPE PE100": "pe100.png",
    "ท่อ HDPE ผนัง 2 ชั้น": "two-layer.png",
    "ข้องอ 45° และ 60°": "elbow-45.png",
    "ข้องอ 90°": "elbow-90.png",
    "สามทางตรง": "equal-tee.png",
    "สามทางวาย 45°": "wye-45.png",
    "สามทางทีวาย": "tee-wye.png",
    "ข้อลด": "reducing-coupling.png",
    "สามทางลด": "reducing-tee.png",
    "ท่อต่อ HDPE สำหรับ Repair Clamp": "repair-clamp.png",
    "สตับเอ็น": "stub-end.png",
    "ชุดเดี่ยวแบบข้างเดียว (เหล็กเหนียว MS)": "single-joint.png",
    "ชุดคู่แบบชุด (เหล็กเหนียว MS)": "double-joint.png",
}


def clean(value: str | None) -> str:
    return " ".join((value or "").replace("\n", " ").split()).strip()


def number(value: str) -> float | None:
    value = clean(value).replace(",", "")
    if not value or value == "-":
        return None
    # The supplied price list uses a dot as a thousands separator in a few
    # cells (for example 1.161 means 1,161 baht). Price columns contain whole
    # baht, so normalize that notation before conversion.
    if re.fullmatch(r"\d{1,3}\.\d{3}", value):
        value = value.replace(".", "")
    try:
        return float(value)
    except ValueError:
        return None


def group_headers(table: list[list[str | None]]) -> list[tuple[str, int, int]]:
    """Return (PN label, price column, optional thickness column)."""
    head = [clean(cell) for cell in table[0]]
    sub = [clean(cell) for cell in table[1]] if len(table) > 1 else []
    groups: list[tuple[str, int, int]] = []
    last = ""
    for index, cell in enumerate(head):
        if cell.startswith("PN"):
            last = cell
        if index == 0 or not last:
            continue
        subcell = sub[index] if index < len(sub) else ""
        if "ราคา" in subcell or (not subcell and index > 0):
            thickness_col = index - 1 if index > 1 and "หนา" in (sub[index - 1] if index - 1 < len(sub) else "") else -1
            groups.append((last, index, thickness_col))
    if not groups:
        for index, cell in enumerate(head[1:], start=1):
            if cell.startswith("PN"):
                groups.append((cell, index, -1))
    return groups


def extract_catalog() -> list[dict]:
    doc = fitz.open(PDF_PATH)
    products: list[dict] = []
    products_without_price: list[dict] = []
    sequence = 1
    for page_index, families in PAGE_FAMILIES.items():
        tables = doc[page_index].find_tables().tables
        for family_name, category, unit, table_index in families:
            rows = tables[table_index].extract()
            groups = group_headers(rows)
            for row in rows[2:]:
                size = clean(row[0] if row else "")
                if not size or "ขนาด" in size:
                    continue
                for pn, price_index, thickness_index in groups:
                    if price_index >= len(row):
                        continue
                    price = number(row[price_index])
                    thickness = clean(row[thickness_index]) if 0 <= thickness_index < len(row) else ""
                    display = f"{family_name} {size} มม. {pn}"
                    product = {
                        "name": display,
                        "family": family_name,
                        "category": category,
                        "size": size,
                        "pn": pn.replace("PN ", "PN"),
                        "thickness": thickness,
                        "unit": unit,
                        "price": price,
                        "sourcePage": page_index + 1,
                        "image": f"/assets/products/{IMAGE_NAMES[family_name]}",
                        "active": True,
                    }
                    if price is None:
                        products_without_price.append(product)
                        continue
                    sku = f"SPP-{page_index + 1:02d}-{sequence:04d}"
                    products.append({"id": sku, "sku": sku, **product})
                    sequence += 1

    # Allocate the new no-price SKUs after all historically priced SKUs. This
    # preserves the existing 1,194 SKU identifiers and prevents references in
    # quotations or external systems from silently pointing at another item.
    for product in products_without_price:
        sku = f"SPP-{product['sourcePage']:02d}-{sequence:04d}"
        products.append({"id": sku, "sku": sku, **product})
        sequence += 1
    return products


def render_crop(doc: fitz.Document, page_no: int, rect: tuple[float, float, float, float], filename: str) -> None:
    page = doc[page_no]
    pix = page.get_pixmap(matrix=fitz.Matrix(2, 2), clip=fitz.Rect(*rect), alpha=True)
    temp = ASSET_PATH / f"_{filename}"
    pix.save(temp)
    image = Image.open(temp).convert("RGBA")
    image.thumbnail((760, 420), Image.Resampling.LANCZOS)
    image.save(ASSET_PATH / filename, optimize=True)
    temp.unlink(missing_ok=True)


def render_embedded(doc: fitz.Document, xref: int, smask: int, filename: str) -> None:
    base = fitz.Pixmap(doc, xref)
    mask = fitz.Pixmap(doc, smask)
    image_pixmap = fitz.Pixmap(base, mask)
    temp = ASSET_PATH / f"_{filename}"
    image_pixmap.save(temp)
    image = Image.open(temp).convert("RGBA")
    image.thumbnail((760, 420), Image.Resampling.LANCZOS)
    image.save(ASSET_PATH / filename, optimize=True)
    temp.unlink(missing_ok=True)


def extract_images() -> None:
    ASSET_PATH.mkdir(parents=True, exist_ok=True)
    doc = fitz.open(PDF_PATH)
    crops = [
        (0, (420, 48, 580, 133), "pe80.png"),
        (1, (420, 48, 580, 133), "pe100.png"),
        (6, (245, 118, 520, 255), "wye-45.png"),
        (7, (235, 118, 525, 255), "tee-wye.png"),
        (8, (340, 85, 575, 170), "reducing-coupling.png"),
        (9, (325, 75, 560, 165), "reducing-tee.png"),
        (10, (35, 125, 245, 280), "repair-clamp.png"),
        (10, (335, 125, 555, 280), "stub-end.png"),
        (11, (35, 125, 295, 255), "single-joint.png"),
        (11, (300, 125, 575, 255), "double-joint.png"),
    ]
    for page, rect, filename in crops:
        render_crop(doc, page, rect, filename)

    # These four product renders are embedded as high-resolution images with
    # separate transparency masks. Extracting them directly produces cleaner
    # catalog thumbnails than clipping the surrounding PDF page.
    for xref, smask, filename in [
        (317, 318, "two-layer.png"),
        (289, 310, "elbow-45.png"),
        (299, 305, "elbow-90.png"),
        (33, 244, "equal-tee.png"),
    ]:
        render_embedded(doc, xref, smask, filename)

    logo_pix = doc[0].get_pixmap(matrix=fitz.Matrix(2.5, 2.5), clip=fitz.Rect(15, 25, 190, 88), alpha=True)
    logo_pix.save(ROOT / "public" / "assets" / "finfast-logo.png")


def main() -> None:
    DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    products = extract_catalog()
    if PIPE_DATA_PATH.exists():
        products.extend(json.loads(PIPE_DATA_PATH.read_text(encoding="utf-8")))
    DATA_PATH.write_text(json.dumps(products, ensure_ascii=False, indent=2), encoding="utf-8")
    extract_images()
    print(f"Extracted {len(products)} SKUs to {DATA_PATH.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
