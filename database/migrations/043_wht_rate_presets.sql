-- Standard withholding-tax rates (อัตราภาษีหัก ณ ที่จ่าย) by income type.
--
-- The 50 ทวิ certificate form previously let the issuer free-type any rate, so a
-- ค่าบริการ certificate could be cut at the wrong percentage. These are the
-- statutory domestic rates; the API validates a certificate's rate against the
-- preset for the chosen income type (custom income types remain free-rate).

CREATE TABLE IF NOT EXISTS wht_income_type_presets (
  code varchar(40) PRIMARY KEY,
  label_th varchar(255) NOT NULL,
  rate numeric(7,4) NOT NULL CHECK (rate BETWEEN 0 AND 100),
  default_form varchar(10) NOT NULL DEFAULT 'pnd53' CHECK (default_form IN ('pnd3','pnd53')),
  sort_order integer NOT NULL DEFAULT 100
);

CREATE UNIQUE INDEX IF NOT EXISTS wht_income_type_presets_label_idx
  ON wht_income_type_presets(label_th);

INSERT INTO wht_income_type_presets(code, label_th, rate, default_form, sort_order) VALUES
  ('service',      'ค่าบริการ',                  3.0000, 'pnd53', 10),
  ('hire_work',    'ค่าจ้างทำของ',               3.0000, 'pnd53', 20),
  ('professional', 'ค่าวิชาชีพอิสระ',            3.0000, 'pnd53', 30),
  ('commission',   'ค่านายหน้า/ค่าคอมมิชชั่น',   3.0000, 'pnd53', 40),
  ('advertising',  'ค่าโฆษณา',                   2.0000, 'pnd53', 50),
  ('rent',         'ค่าเช่าทรัพย์สิน',           5.0000, 'pnd53', 60),
  ('transport',    'ค่าขนส่ง',                   1.0000, 'pnd53', 70),
  ('royalty',      'ค่าสิทธิ (Royalty)',         3.0000, 'pnd53', 80),
  ('interest',     'ค่าดอกเบี้ย',                1.0000, 'pnd53', 90)
ON CONFLICT (code) DO UPDATE SET
  label_th = EXCLUDED.label_th, rate = EXCLUDED.rate,
  default_form = EXCLUDED.default_form, sort_order = EXCLUDED.sort_order;

COMMENT ON TABLE wht_income_type_presets IS
  'Statutory domestic withholding-tax rates keyed by income type; used to validate 50 ทวิ certificates.';
