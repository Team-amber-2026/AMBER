import { afterEach, describe, expect, it, vi } from "vitest";

import {
  calculateReceiptImageSize,
  choosePreferredShopNameCandidate,
  extractPurchasedAt,
  extractShopName,
  extractShopNameCandidate,
  extractTotalAmount,
  extractTotalCandidate,
  mergeReceiptOcrText,
  resolveFieldCandidate,
  runReceiptOcr,
  shouldReanalyzeReceiptBody,
  toClientOCRResult,
} from "./receiptOcr";

const { recognize } = vi.hoisted(() => ({ recognize: vi.fn() }));

vi.mock("tesseract.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("tesseract.js")>(),
  createWorker: vi.fn(async () => ({ recognize, setParameters: vi.fn(async () => undefined) })),
}));

describe("receipt OCR field extraction", () => {
  it("prefers a candidate supported by multiple recognition passes", () => {
    expect(resolveFieldCandidate([
      { value: 1000, confidence: 80 },
      { value: 1200, confidence: 90 },
      { value: 1000, confidence: 75 },
    ])).toEqual({ value: 1000, confidence: 86 });
  });

  it("does not include field confidence in data sent for saving", () => {
    const result = {
      shop_name: "Market",
      purchased_at: "2026-06-12",
      total_amount: 1200,
      raw_ocr_text: "合計 1200",
      confidence: 90,
      field_confidence: { shop_name: 90, purchased_at: 85, total_amount: 92 },
      engine: "tesseract.js" as const,
    };

    expect(toClientOCRResult(result)).not.toHaveProperty("field_confidence");
  });

  it("removes OCR punctuation before the shop name", () => {
    expect(
      extractShopName([
        { text: "= FamilyMart", confidence: 91 },
        { text: "京都府京都市下京区五条通", confidence: 98 },
      ]),
    ).toBe("FamilyMart");
  });

  it("prefers a faint shop name in the receipt header over high-confidence footer text", () => {
    expect(
      extractShopName([
        { text: "ありがとうございました", confidence: 99, top: 0.88 },
        { text: "Amber Market", confidence: 61, top: 0.12 },
      ]),
    ).toBe("Amber Market");
  });

  it("prefers the first header line when the shop and product use the same font size", () => {
    expect(
      extractShopName([
        { text: "アンバーマート", confidence: 62, top: 0.06, height: 22 },
        { text: "牛乳", confidence: 96, top: 0.16, height: 22 },
        { text: "合計 198", confidence: 99, top: 0.82, height: 22 },
      ]),
    ).toBe("アンバーマート");
  });

  it("prefers a readable branch line over a short logo-like Latin token", () => {
    expect(
      extractShopName([
        { text: "Que", confidence: 91, top: 0.05, height: 40 },
        { text: "西小路店", confidence: 86, top: 0.15, height: 24 },
      ]),
    ).toBe("西小路店");
  });

  it("combines a readable Latin brand with its branch name", () => {
    expect(
      extractShopName([
        { text: "FamilyMart", confidence: 92, top: 0.04, height: 42, left: 0.3, right: 0.7 },
        { text: "五条大宮店", confidence: 88, top: 0.13, height: 24, left: 0.2, right: 0.5 },
      ]),
    ).toBe("FamilyMart 五条大宮店");
  });

  it("combines a Japanese brand and branch while excluding nearby store information", () => {
    expect(
      extractShopName([
        { text: "マツモト", confidence: 62, top: 0.04, height: 36, left: 0.3, right: 0.7 },
        {
          text: "西小路店 B® 075-811-3458",
          confidence: 88,
          top: 0.09,
          height: 24,
          left: 0.2,
          right: 0.48,
        },
        { text: "お電話のお問い合わせは、営業日の", confidence: 99, top: 0.18, height: 22 },
        { text: "午前9時から午後8時までと", confidence: 99, top: 0.22, height: 22 },
        { text: "させて頂いております。", confidence: 99, top: 0.26, height: 22 },
      ]),
    ).toBe("マツモト 西小路店");
  });

  it("pairs a brand and branch when OCR has no bounding boxes", () => {
    expect(extractShopName([
      { text: "FamilyMart", confidence: 75 },
      { text: "五条 大宮店", confidence: 95 },
      { text: "合計 ¥755", confidence: 95 },
    ])).toBe("FamilyMart 五条 大宮店");
  });

  it.each([
    "牛乳 198",
    "期間限定ケーキ 398",
    "米菓\t8",
  ])("does not attach an unmarked product price to the shop: %s", (productLine) => {
    expect(extractShopName([
      { text: productLine, confidence: 90 },
      { text: "西小路店", confidence: 95 },
      { text: "合計 ¥755", confidence: 95 },
    ])).toBe("西小路店");
  });

  it.each(["AMBER  365", "スーパー 24"])(
    "keeps a number inside a plausible brand when spacing resembles a price: %s",
    (brandLine) => {
      expect(extractShopName([
        { text: brandLine, confidence: 90 },
        { text: "西小路店", confidence: 95 },
        { text: "合計 ¥755", confidence: 95 },
      ])).toBe(`${brandLine.replace(/\s+/g, " ")} 西小路店`);
    },
  );

  it("does not prepend an unrelated Japanese product to a completed shop name", () => {
    expect(extractShopName([
      { text: "牛乳", confidence: 60 },
      { text: "松本 西小路店", confidence: 95 },
      { text: "合計 ¥755", confidence: 95 },
    ])).toBe("松本 西小路店");
  });

  it("does not mistake contact and business-hour text for the shop name", () => {
    expect(
      extractShopName([
        { text: "お電話のお問い合わせは、営業日の", confidence: 99, top: 0.05 },
        { text: "午前9時から午後8時までと", confidence: 99, top: 0.12 },
        { text: "させて頂いております。", confidence: 99, top: 0.18 },
      ]),
    ).toBeNull();
  });

  it("does not combine an unrelated screen label with a receipt branch", () => {
    expect(
      extractShopName([
        { text: "Vscode", confidence: 99, top: 0.1, left: 0.82, right: 0.96 },
        {
          text: "西小路店 B® 075-811-3458",
          confidence: 90,
          top: 0.13,
          left: 0.2,
          right: 0.48,
        },
      ]),
    ).toBe("西小路店");
  });

  it("does not combine a distant header label with a receipt branch", () => {
    expect(
      extractShopName([
        { text: "Vscode", confidence: 99, top: 0.01, left: 0.35, right: 0.65 },
        { text: "西小路店", confidence: 90, top: 0.28, left: 0.3, right: 0.55 },
      ]),
    ).toBe("西小路店");
  });

  it("prefers the raw OCR shop name when a plausible full-text candidate exists", () => {
    const rawText = [
      { text: "アイリス商店", confidence: 92, top: 0.22 },
      { text: "ありがとうございました", confidence: 98, top: 0.88 },
    ];
    const headerText = [
      { text: "Thank you for shopping", confidence: 96, top: 0.18 },
      { text: "アイリス商店", confidence: 64, top: 0.12 },
    ];

    expect(
      choosePreferredShopNameCandidate(
        [extractShopNameCandidate(rawText)],
        extractShopNameCandidate(headerText),
      ),
    ).toEqual({ value: "アイリス商店", confidence: 92 });
  });

  it("uses a header-only candidate when the full-page candidate is weak", () => {
    expect(
      choosePreferredShopNameCandidate(
        [{ value: "牛乳", confidence: 86 }],
        { value: "アンバーマート", confidence: 70 },
      ),
    ).toEqual({ value: "アンバーマート", confidence: 70 });
  });

  it("uses the image position when OCR returns lines out of visual order", () => {
    expect(
      extractShopName([
        { text: "下部の案内文字", confidence: 99, top: 0.8 },
        { text: "アンバーマート", confidence: 72, top: 0.08 },
      ]),
    ).toBe("アンバーマート");
  });

  it.each([
    "毎度ありがとうございます",
    "単行本",
    "領 収 書",
    "領 収 証",
    "レ シ ー ト",
    "予めご了承ください",
    "ご了承くださいませ",
    "くださいませ",
  ])("does not select receipt boilerplate as the shop name: %s", (boilerplate) => {
    expect(
      extractShopName([
        { text: boilerplate, confidence: 99, top: 0.05 },
        { text: "マツモト", confidence: 62, top: 0.16 },
      ]),
    ).toBe("マツモト");
  });

  it("extracts a spaced Japanese receipt date", () => {
    expect(extractPurchasedAt("2026年 6月12日 (金) 9:10")).toBe("2026-06-12");
  });

  it("normalizes a two-digit year and hyphen-separated receipt date", () => {
    expect(extractPurchasedAt("26-07-25")).toBe("2026-07-25");
  });

  it("does not extract a date from the middle of a telephone number", () => {
    expect(extractPurchasedAt("TEL 0120-12-1234")).toBeNull();
    expect(extractPurchasedAt("TEL 0120-12-1234\n26-07-25")).toBe("2026-07-25");
  });

  it("uses a repeated tax-inclusive amount when the total label is unreadable", () => {
    const text = [
      "8 % 対象 ¥746)",
      "内消費税等 ¥55)",
    ].join("\n");

    expect(extractTotalAmount(text)).toBe(746);
  });

  it("does not mistake a product's taxable amount for the receipt total", () => {
    const text = [
      "※名物厚切ローストンカツ ¥398",
      "(外8% 対象 ¥398)",
      "外8% ¥31",
    ].join("\n");

    expect(extractTotalAmount(text)).toBeNull();
  });

  it("handles a misrecognized total label and the following tax-base line", () => {
    const text = [
      "含- 言二 ギ\\7スス",
      "( 8%対象 \\746)",
      "内消費税等 \\55)",
    ].join("\n");

    expect(extractTotalAmount(text)).toBe(746);
  });

  it("does not mistake payment or change for the total", () => {
    const text = [
      "合 計 ¥746",
      "お預り ¥5,050",
      "お釣り ¥4,304",
    ].join("\n");

    expect(extractTotalAmount(text)).toBe(746);
  });

  it("ignores a pre-discount subtotal when a final total is present", () => {
    const text = [
      "割引前商品合計 ¥2,500",
      "割引 ¥500",
      "合計 ¥2,000",
    ].join("\n");

    expect(extractTotalAmount(text)).toBe(2000);
  });

  it("prefers the total amount even when a subtotal is written on the same line", () => {
    expect(extractTotalAmount("小計 ¥1,000 合計 ¥1,200")).toBe(1200);
  });

  it("does not let a later item amount override the same-line total", () => {
    expect(extractTotalAmount("合計 ¥1200\n商品A ¥500")).toBe(1200);
  });

  it("ignores non-currency aggregate totals such as points before a valid final total", () => {
    expect(extractTotalAmount("合計 ¥1200\n今回獲得ポイント合計 12")).toBe(1200);
  });

  it("ignores aggregate point totals that appear just after the total keyword", () => {
    expect(extractTotalAmount("合計 ¥1200\n合計ポイント 12")).toBe(1200);
  });

  it("keeps the real total when a point summary is appended after the amount", () => {
    expect(extractTotalAmount("合計 ¥1200（ポイント利用 100）")).toBe(1200);
  });

  it("keeps the real total when a point summary is stated before the amount on the same line", () => {
    expect(extractTotalAmount("合計（ポイント利用 100）¥1,200")).toBe(1200);
    expect(extractTotalAmount("合計（ポイント利用 100）1,200円")).toBe(1200);
    expect(extractTotalAmount("合計 ポイント利用 100 ¥1,200")).toBe(1200);
  });

  it("does not treat a point-aggregate label as a total when it is directly attached to the keyword", () => {
    expect(extractTotalAmount("合計ポイント ¥100")).toBeNull();
  });

  it("allows a trailing marker on a following-line total", () => {
    expect(extractTotalAmount("合計\n¥1,200※")).toBe(1200);
  });

  it("does not treat a product line as the total when only the total label is on the previous line", () => {
    expect(extractTotalAmount("合計\n商品A ¥50")).toBeNull();
  });

  it("keeps the same-line total confidence and ignores unrelated next-line payment data", () => {
    expect(
      extractTotalCandidate(
        "合計 ¥1200\nお預り ¥5,050\nお釣り ¥4,304",
        [
          { text: "合計 ¥1200", confidence: 98 },
          { text: "お預り ¥5,050", confidence: 90 },
          { text: "お釣り ¥4,304", confidence: 20 },
        ],
        95,
      ),
    ).toEqual({ value: 1200, confidence: 98, evidence: "labeledTotal" });
  });

  it("accepts a following-line total with a trailing amount marker", () => {
    expect(
      extractTotalCandidate(
        "合計\n¥1,200※",
        [
          { text: "合計", confidence: 95 },
          { text: "¥1,200※", confidence: 90 },
        ],
        95,
      ),
    ).toEqual({ value: 1200, confidence: 90, evidence: "labeledTotal" });
  });

  it("keeps labeled evidence when only the raw text contains the total label", () => {
    expect(extractTotalCandidate("合計 ¥755", [{ text: "¥755", confidence: 90 }], 82))
      .toEqual({ value: 755, confidence: 82, evidence: "labeledTotal" });
  });

  it("does not mark repeated product prices as inferred totals", () => {
    const lines = [
      { text: "牛乳 ¥198", confidence: 80 },
      { text: "チーズ ¥198", confidence: 80 },
    ];
    const text = lines.map((line) => line.text).join("\n");
    expect(extractTotalCandidate(text, lines, 80))
      .toEqual({ value: null, confidence: 0 });
  });

  it("does not infer a total from repeated prices on different product rows", () => {
    const lines = [
      { text: "牛乳 ¥198", confidence: 90 },
      { text: "豆乳 ¥198", confidence: 90 },
    ];
    expect(extractTotalCandidate(lines.map((line) => line.text).join("\n"), lines, 90))
      .toEqual({ value: null, confidence: 0 });
  });

  it("does not use cash tendered or change when the total label is missing", () => {
    expect(extractTotalAmount("現金 5000\nお釣り 4200")).toBeNull();
    expect(extractTotalAmount("現金 ¥5,000\nお釣り ¥4,200")).toBeNull();
  });

  it("extracts a same-line total without a currency symbol", () => {
    expect(extractTotalAmount("合計 1280")).toBe(1280);
  });

  it("extracts a following-line total without a currency symbol", () => {
    expect(extractTotalAmount("合計\n1280")).toBe(1280);
  });

  it("extracts a total below 100 yen", () => {
    expect(extractTotalAmount("合計 ¥80")).toBe(80);
  });

  it("does not use a receipt date as the total", () => {
    expect(extractTotalAmount("2026/07/25 合計 ¥746")).toBe(746);
  });

  it("does not use a time, percentage, or item count as the total", () => {
    expect(extractTotalAmount("合計 9:10 2点 8%対象 ¥746")).toBe(746);
  });

  it("prefers a currency amount over unrelated metadata after the keyword", () => {
    expect(extractTotalAmount("合計 注文No. 2026 ¥746")).toBe(746);
  });

  it("does not treat product or discount subtotals as the final total", () => {
    expect(
      extractTotalAmount([
        "商品合計 ¥805",
        "値引合計 -50",
        "合計 ¥755",
        "お預り ¥1,055",
        "お釣り ¥300",
      ].join("\n")),
    ).toBe(755);
  });

  it("re-runs the body pass when metadata exists but product rows are missing", () => {
    const lines = Array.from({ length: 10 }, (_, index) => ({
      text: index < 3 ? `¥${index + 1}00` : "登録番号 metadata",
      confidence: 90,
      top: 0.2 + index * 0.03,
    }));
    expect(shouldReanalyzeReceiptBody([lines])).toBe(true);
  });

  it("does not re-run the body pass when product rows are present", () => {
    const lines = [
      { text: "テリヤキチキンとたまご ¥348", confidence: 90, top: 0.3 },
      { text: "野菜生活マンゴーサラダ ¥135", confidence: 90, top: 0.35 },
      { text: "3種のミックスサンド ¥322", confidence: 90, top: 0.4 },
      ...Array.from({ length: 7 }, () => ({
        text: "案内文",
        confidence: 90,
        top: 0.5,
      })),
    ];
    expect(shouldReanalyzeReceiptBody([lines])).toBe(false);
  });

  it("merges only missing focused product rows without duplicating existing lines", () => {
    expect(mergeReceiptOcrText(
      "テリヤキチキンとたまご ¥348\n合計 ¥755",
      ["テリヤキチキンとたまご ¥348", "野菜生活マンゴーサラダ ¥135"],
    )).toBe("テリヤキチキンとたまご ¥348\n合計 ¥755\n野菜生活マンゴーサラダ ¥135");
  });

  it.each([
    ["牛乳 ¥198", "豆乳 ¥198"],
    ["ごま ¥198", "こま ¥198"],
    ["牛乳500ml ¥198", "牛乳1000ml ¥198"],
    ["牛乳 1個 ¥198", "牛乳 2個 ¥198"],
    ["牛乳 ¥198 1個", "牛乳 ¥198 2個"],
    ["牛乳 198", "牛乳 1,980"],
    ["国産小麦の白あんぱん ¥198", "国産小麦の黒あんぱん ¥198"],
    ["テリヤキチキンとたまこ 1個 ¥348", "テリヤキチキンとたまご 2個 ¥348"],
  ])("keeps separate product rows: %s and %s", (base, supplemental) => {
    expect(mergeReceiptOcrText(base, [supplemental])).toBe(`${base}\n${supplemental}`);
  });

  it("preserves repeated product rows when supplemental OCR has more occurrences", () => {
    expect(mergeReceiptOcrText(
      "テリヤキチキンとたまこ ¥348",
      ["テリヤキチキンとたまご ¥348", "テリヤキチキンとたまご ¥348"],
    )).toBe("テリヤキチキンとたまこ ¥348\nテリヤキチキンとたまご ¥348");
  });

  it("finds both fuzzy pairs when one supplemental row has only one possible match", () => {
    const base = "こんがり焼きたまこパン ¥348\nこんかり焼きたまごパン ¥348";
    expect(mergeReceiptOcrText(base, [
      "こんがり焼きたまごパン ¥348",
      "こんがり焼ぎたまこパン ¥348",
    ])).toBe(base);
  });

  it("deduplicates the same product across inline and split price formats", () => {
    expect(mergeReceiptOcrText("牛乳５００ｍｌ\n￥１，９８０", ["牛 乳500ml 1980"]))
      .toBe("牛乳５００ｍｌ\n￥１，９８０");
  });

  it("deduplicates a long product name with one missing dakuten at the same price", () => {
    expect(mergeReceiptOcrText(
      "テリヤキチキンとたまこ ¥348\n合計 ¥348",
      ["テリヤキチキンとたまご", "348"],
    )).toBe("テリヤキチキンとたまこ ¥348\n合計 ¥348");
  });

  it("does not append totals, receipt metadata, or unpaired amounts as products", () => {
    expect(mergeReceiptOcrText("牛乳 ¥198", [
      "¥100", "合計", "¥1,200", "登録番号 T1234567890123", "250", "お預り 2000",
    ])).toBe("牛乳 ¥198");
  });
});

describe("receipt OCR recognition passes", () => {
  afterEach(() => {
    recognize.mockReset();
    vi.unstubAllGlobals();
  });

  function mockReceiptImage() {
    vi.stubGlobal("createImageBitmap", async () => ({ width: 200, height: 400, close: vi.fn() }));
    vi.stubGlobal("document", {
      createElement: () => {
        const data = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]);
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: vi.fn(),
            getImageData: () => ({ data }),
            putImageData: vi.fn(),
          }),
        };
      },
    });
    return new File([], "receipt.png", { type: "image/png" });
  }

  function mockOcrResultWithLines(text: string, confidence: number) {
    return {
      data: {
        text,
        confidence,
        blocks: [{
          paragraphs: [{
            lines: text.split("\n").map((line, index) => ({
              text: line,
              confidence,
              bbox: {
                x0: 40,
                x1: 160,
                y0: index * 30,
                y1: index * 30 + 20,
              },
            })),
          }],
        }],
      },
    };
  }

  it.each([
    ["FamilyMartt", 60, "FamilyMart", 100, "FamilyMart", 100],
    ["FamilyMartt\n五条大宮店", 60, "FamilyMart", 100, "FamilyMart 五条大宮店", 80],
    ["FamilyMart 5条店", 60, "FamilyMart", 100, "FamilyMart 5条店", 80],
    ["DEAN & DELUCA 新宿店", 60, "DEAN & DELUCA", 100, "DEAN & DELUCA 新宿店", 80],
    ["B-R 31 ICE CREAM 新宿店", 60, "B-R 31 ICE CREAM", 100, "B-R 31 ICE CREAM 新宿店", 80],
    ["B-R 31 ICE CREAM 5条店", 60, "B-R 31 ICE CREAM", 100, "B-R 31 ICE CREAM 5条店", 80],
    ["B-R 31 ICE CREAM 5 条店", 60, "B-R 31 ICE CREAM", 100, "B-R 31 ICE CREAM 5 条店", 80],
    ["AMBER 24 新宿店", 60, "AMBER 24", 100, "AMBER 24 新宿店", 80],
    ["7-Eleven\n新宿店", 60, "7-Eleven", 100, "7-Eleven 新宿店", 80],
    ["FamilyMart", 95, "FamilyMartt", 70, "FamilyMart", 88],
  ])("selects the shop spelling by confidence and support for %s", async (
    fullPageName, fullPageConfidence, headerName, headerConfidence, expectedName, expectedConfidence,
  ) => {
    const image = mockReceiptImage();
    const fullPage = mockOcrResultWithLines(
      `${fullPageName}\n合計 ¥755`,
      fullPageConfidence,
    );
    const header = mockOcrResultWithLines(headerName, headerConfidence);
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(header)
      .mockResolvedValueOnce(header)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect(await runReceiptOcr(image)).toMatchObject({
      shop_name: expectedName,
      field_confidence: { shop_name: expectedConfidence },
    });
  });

  it("does not combine a FamilyMart brand with a different header store branch", async () => {
    const image = mockReceiptImage();
    const familyMart = {
      data: { text: "FamilyMart\n合計 ¥755", confidence: 100 },
    };
    const lawsonBranch = {
      data: {
        text: "Lawson\n京都店",
        confidence: 100,
      },
    };
    recognize
      .mockResolvedValueOnce(familyMart)
      .mockResolvedValueOnce(familyMart)
      .mockResolvedValueOnce(familyMart)
      .mockResolvedValueOnce(lawsonBranch)
      .mockResolvedValueOnce(lawsonBranch)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    const result = await runReceiptOcr(image);
    expect(result.shop_name).not.toBe("FamilyMart 京都店");
    expect(result.shop_name).not.toBe("Lawson 五条大宮店");
  });

  it.each([false, true])("keeps a brand and branch without bounding boxes (blocks: %s)", async (withBlocks) => {
    const image = mockReceiptImage();
    const text = "FamilyMart\n五条大宮店\n合計 ¥755";
    const confidence = 90;
    const lines = text.split("\n").map((line) => ({ text: line, confidence }));
    const blocks = withBlocks ? [{ paragraphs: [{ lines }] }] : undefined;
    recognize.mockResolvedValue({ data: { text, confidence, blocks } });

    expect((await runReceiptOcr(image)).shop_name).toBe("FamilyMart 五条大宮店");
  });

  it("keeps the branch on a two-line OCR result when header passes are empty", async () => {
    const image = mockReceiptImage();
    const fullPage = { data: { text: "FamilyMart\n五条大宮店", confidence: 90 } };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe("FamilyMart 五条大宮店");
  });

  it.each(["ジャパン", "肉のハナマサ", "清水", "ジャパン 365"].flatMap((brand) =>
    [true, false].map((withBlocks) => ({ brand, withBlocks })),
  ))("keeps $brand and its branch (with blocks: $withBlocks)", async ({ brand, withBlocks }) => {
    const image = mockReceiptImage();
    const text = `${brand}\n西小路店\n合計 ¥755`;
    const fullPage = withBlocks ? mockOcrResultWithLines(text, 90) : { data: { text, confidence: 90 } };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe(`${brand} 西小路店`);
  });

  it.each([true, false])("caps a spaced branch without a proven brand (with blocks: %s)", async (withBlocks) => {
    const image = mockReceiptImage();
    const text = "五条 大宮店\n合計 ¥755";
    const fullPage = withBlocks ? mockOcrResultWithLines(text, 90) : { data: { text, confidence: 90 } };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect(await runReceiptOcr(image)).toMatchObject({
      shop_name: "五条 大宮店",
      field_confidence: { shop_name: 65 },
    });
  });

  it.each([
    ["マツモト", "マツモト 西小路店"],
    ["五条", "五条 大宮店"],
  ])("keeps %s in the longer OCR reading without certifying the split", async (prefix, name) => {
    const image = mockReceiptImage();
    const fullPage = mockOcrResultWithLines(`${name}\n合計 ¥755`, 90);
    const header = mockOcrResultWithLines(prefix, 100);
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(header)
      .mockResolvedValueOnce(header)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect(await runReceiptOcr(image)).toMatchObject({
      shop_name: name,
      field_confidence: { shop_name: 65 },
    });
  });

  it.each([
    { branches: [["西小路店", 90], ["西院店", 30], ["西小路店", 90]], shopName: "マツモト 西小路店", confidence: 65 },
    { branches: [["西院店", 75], ["西小路店", 90]], shopName: "マツモト 西小路店", confidence: 59 },
    { branches: [["西院店", 55], ["西小路店", 30]], shopName: "マツモト 西院店", confidence: 43 },
    { branches: [["西院店", 90], ["西小路店", 90]], shopName: "マツモト", confidence: 59 },
  ] as const)("weighs support and confidence for competing branches %j", async ({
    branches, shopName, confidence,
  }) => {
    const image = mockReceiptImage();
    const header = mockOcrResultWithLines("マツモト", 100);
    for (const [branch, branchConfidence] of branches) {
      recognize.mockResolvedValueOnce(mockOcrResultWithLines(
        `マツモト ${branch}\n合計 ¥755`,
        branchConfidence,
      ));
    }
    if (branches.length === 2) {
      recognize.mockResolvedValueOnce({ data: { text: "", confidence: 0 } });
    }
    recognize
      .mockResolvedValueOnce(header)
      .mockResolvedValueOnce(header)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect(await runReceiptOcr(image)).toMatchObject({
      shop_name: shopName,
      field_confidence: { shop_name: confidence },
    });
  });

  it.each([true, false])("ignores an unpriced promotional product line (with blocks: %s)", async (withBlocks) => {
    const image = mockReceiptImage();
    const text = "期間限定ケーキ\n松本 西小路店\n合計 ¥755";
    const fullPage = withBlocks ? mockOcrResultWithLines(text, 90) : { data: { text, confidence: 90 } };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    const result = await runReceiptOcr(image);
    expect(result.shop_name).toBe("松本 西小路店");
    expect(result.raw_ocr_text).toContain("期間限定ケーキ");
  });

  it.each([
    ["FamilyMart", "五条 大宮店"],
    ["マツモト", "西大路 大宮店"],
  ].flatMap(([brand, branch]) => [19, 20, 21].map((gap) => ({ brand, branch, gap }))))(
    "keeps $brand before a spaced branch when the confidence gap is $gap",
    async ({ brand, branch, gap }) => {
      const image = mockReceiptImage();
      const fullPage = mockOcrResultWithLines(`${brand}\n${branch}\n合計 ¥755`, 95);
      fullPage.data.blocks[0].paragraphs[0].lines[0].confidence = 95 - gap;
      recognize
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValue({ data: { text: "", confidence: 0 } });

      expect((await runReceiptOcr(image)).shop_name).toBe(`${brand} ${branch}`);
    },
  );

  it.each([
    { line: "CORN FLAKES  398", shopName: "西小路店" },
    { line: "期間限定ケーキ 398", shopName: "西小路店" },
    { line: "米菓  98", shopName: "西小路店" },
    { line: "米菓\t8", shopName: "西小路店" },
    { line: "AMBER 365", shopName: "AMBER 365 西小路店" },
    { line: "AMBER  365", shopName: "AMBER 365 西小路店" },
    { line: "AMBER\t365", shopName: "AMBER 365 西小路店" },
    { line: "アンバー 365", shopName: "アンバー 365 西小路店" },
  ].flatMap((sample) => [true, false].map((withBlocks) => ({ ...sample, withBlocks }))))(
    "extracts $shopName from $line (with blocks: $withBlocks)",
    async ({ line, shopName, withBlocks }) => {
      const image = mockReceiptImage();
      const text = `${line}\n西小路店\n合計 ¥755`;
      const fullPage = withBlocks ? mockOcrResultWithLines(text, 90) : { data: { text, confidence: 90 } };
      recognize
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValue({ data: { text: "", confidence: 0 } });

      const result = await runReceiptOcr(image);
      expect(result.shop_name).toBe(shopName);
      expect(result.raw_ocr_text).toContain(line);
      if (shopName === "西小路店") {
        expect(result.field_confidence.shop_name).toBeLessThan(70);
      }
    },
  );

  it.each([true, false])("keeps a numbered Japanese brand on its own (with blocks: %s)", async (withBlocks) => {
    const image = mockReceiptImage();
    const text = "アンバー 365\n合計 ¥755";
    const fullPage = withBlocks ? mockOcrResultWithLines(text, 90) : { data: { text, confidence: 90 } };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe("アンバー 365");
  });

  it("keeps the branch when a focused pass reads only the numbered Japanese brand", async () => {
    const image = mockReceiptImage();
    const fullPage = mockOcrResultWithLines("アンバー 365\n西小路店\n合計 ¥755", 60);
    const header = mockOcrResultWithLines("アンバー 365", 100);
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(header)
      .mockResolvedValueOnce(header)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe("アンバー 365 西小路店");
  });

  it("does not use a larger item line as the shop brand", async () => {
    const image = mockReceiptImage();
    const product = "期間限定ケーキ  398";
    const fullPage = mockOcrResultWithLines(`${product}\n西小路店\n合計 ¥755`, 90);
    const item = fullPage.data.blocks[0].paragraphs[0].lines[0];
    item.bbox.y1 = item.bbox.y0 + 40;
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    const result = await runReceiptOcr(image);
    expect(result.shop_name).toBe("西小路店");
    expect(result.field_confidence.shop_name).toBeLessThan(70);
    expect(result.raw_ocr_text).toContain(product);
  });

  it.each([
    ["FamilyMart\n五条 大宮店", "FamilyMart 五条 大宮店"],
    ["マツモト\n西大路 大宮店", "マツモト 西大路 大宮店"],
    ["スーパー 24\n西小路店", "スーパー 24 西小路店"],
    ["スーパー 24", "スーパー 24"],
    ["スーパー 365\n西小路店", "スーパー 365 西小路店"],
    ["スーパー  365\n西小路店", "スーパー 365 西小路店"],
    ["牛乳 198\n西小路店", "西小路店"],
    ["食パン 98\n西小路店", "西小路店"],
    ["期間限定ケーキ  398\n西小路店", "西小路店"],
    ["マツモト\nマツモト 西小路店", "マツモト 西小路店"],
  ])("preserves the store name from full-page OCR of %j", async (storeLines, shopName) => {
    const image = mockReceiptImage();
    const fullPage = mockOcrResultWithLines(`${storeLines}\n合計 ¥755`, 90);
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe(shopName);
  });

  it.each([
    ["牛乳 198\n西小路店", "西小路店"],
    ["マツモト\nマツモト 西小路店", "マツモト 西小路店"],
  ])("keeps the correct shop name without layout data for %j", async (storeLines, shopName) => {
    const image = mockReceiptImage();
    const fullPage = { data: { text: `${storeLines}\n合計 ¥755`, confidence: 90 } };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe(shopName);
  });

  it.each([
    [["いらっしゃいませ"], "マツモト 西小路店"],
    [["牛乳 ¥198"], "西小路店"],
    [["牛乳 198円"], "西小路店"],
    [["牛乳", "198"], "西小路店"],
    [["CORN FLAKES", "¥198"], "西小路店"],
    [["牛乳"], "マツモト 西小路店"],
    [["牛乳"], "松本 西小路店"],
    [["牛乳"], "マツモト カラスマ店"],
    [["牛乳", "松本"], "松本 西小路店"],
  ])("does not prepend non-brand text %j to a shop name", async (precedingLines, shopName) => {
    const image = mockReceiptImage();
    const text = [...precedingLines, shopName, "合計 ¥755"].join("\n");
    const fullPage = mockOcrResultWithLines(text, 95);
    fullPage.data.blocks[0].paragraphs[0].lines.forEach((line, index) => {
      line.confidence = index < precedingLines.length ? 60 : 95;
      line.bbox.y0 = 4 + index * 20;
      line.bbox.y1 = 20 + index * 20;
    });
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe(shopName);
  });

  it("keeps contact text in the OCR body without selecting it as the shop", async () => {
    const image = mockReceiptImage();
    const text = [
      "Que",
      "西小路店 B® 075-811-3458",
      "お電話のお問い合わせは、営業日の",
      "午前9時から午後8時までと",
      "させて頂いております。",
      "合計 ¥429",
    ].join("\n");
    recognize.mockResolvedValue({ data: { text, confidence: 95 } });

    const result = await runReceiptOcr(image);

    expect(result.shop_name).toBe("西小路店");
    expect(result.field_confidence.shop_name).toBeLessThanOrEqual(65);
    expect(result.raw_ocr_text).toContain("お電話のお問い合わせは、営業日の");
  });

  it("keeps differently numbered branches in separate shop groups", async () => {
    const image = mockReceiptImage();
    const fullPage = { data: { text: "FamilyMart 6条店\n合計 ¥755", confidence: 60 } };
    const header = { data: { text: "FamilyMart 6条店", confidence: 60 } };
    recognize
      .mockResolvedValueOnce({ data: { text: "FamilyMart 5条店\n合計 ¥755", confidence: 95 } })
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(header)
      .mockResolvedValueOnce(header)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect((await runReceiptOcr(image)).shop_name).toBe("FamilyMart 6条店");
  });

  it.each([false, true])("reserves exact product matches before fuzzy matches (reverse: %s)", async (reverse) => {
    const image = mockReceiptImage();
    const text = "こんがり焼きたまこパン ¥348\nこんかり焼きたまごパン ¥348\n合計 ¥696";
    const fullPage = { data: { text, confidence: 90 } };
    const supplemental = ["こんがり焼きたまごパン ¥348", "こんがり焼きたまこパン ¥348"];
    if (reverse) {
      supplemental.reverse();
    }
    const emptyHeader = { data: { text: "", confidence: 0 } };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(emptyHeader)
      .mockResolvedValueOnce(emptyHeader)
      .mockResolvedValueOnce({
        data: {
          text: supplemental.join("\n"),
          confidence: 100,
          blocks: [{
            paragraphs: [{
              lines: supplemental.map((line, index) => ({
                text: line,
                confidence: 100,
                bbox: { y0: 35 + index * 30, y1: 55 + index * 30 },
              })),
            }],
          }],
        },
      });

    expect((await runReceiptOcr(image)).raw_ocr_text).toBe(text);
  });

  it.each([
    ["FamilyMart", "五条大宮店"],
    ["マツモト", "西小路店"],
  ])("includes branch confidence when combining %s with its branch", async (brand, branch) => {
    const image = mockReceiptImage();
    const fullPage = { data: { text: "合計 ¥755", confidence: 100 } };
    const header = {
      data: {
        text: `${brand}\n${branch}`,
        confidence: 100,
        blocks: [{
          paragraphs: [{
            lines: [
              { text: brand, confidence: 100, bbox: { x0: 60, x1: 140, y0: 0, y1: 20 } },
              { text: branch, confidence: 30, bbox: { x0: 60, x1: 140, y0: 30, y1: 50 } },
            ],
          }],
        }],
      },
    };
    recognize
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(header)
      .mockResolvedValueOnce(header)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });

    expect(await runReceiptOcr(image)).toMatchObject({
      shop_name: `${brand} ${branch}`,
      field_confidence: { shop_name: 65 },
    });
  });

  it("supplements product rows and prefers the labeled total from the focused pass", async () => {
    const image = mockReceiptImage();
    const text = "TEL 0120-12-1234\n牛乳 ¥198\nチーズ ¥198\n26-07-25";
    const pixels: number[][] = [];
    const fullPagePass = async (canvas: HTMLCanvasElement) => {
      const data = canvas.getContext("2d")!.getImageData(0, 0, 2, 1).data;
      pixels.push([data[0], data[4]]);
      return { data: { text, confidence: 80 } };
    };
    // Supply the focused results after the full-page and header passes.
    for (let pass = 0; pass < 5; pass += 1) {
      recognize.mockImplementationOnce(fullPagePass);
    }
    recognize
      .mockResolvedValueOnce({
        data: { text: "豆乳 ¥198\n食パン 159\n果汁\n¥200\n米菓\n110", confidence: 100 },
      })
      .mockResolvedValueOnce({ data: { text: "合計 ¥755", confidence: 100 } });

    const result = await runReceiptOcr(image);

    expect(result.purchased_at).toBe("2026-07-25");
    expect(pixels[2]).toEqual([0, 255]);
    expect(pixels[4]).toEqual([255, 0]);
    expect(result).toMatchObject({
      raw_ocr_text: `${text}\n豆乳 ¥198\n食パン 159\n果汁\n¥200\n米菓\n110`,
      total_amount: 755,
    });
  });


  it("records a rejected tax-base candidate and keeps shop and date unchanged", async () => {
    const page = { data: { text: "Amber Market\n2026年7月25日\n牛乳 ¥200\n8%対象 ¥746", confidence: 90 } };
    recognize.mockResolvedValue(page);
    const baseline = await runReceiptOcr(mockReceiptImage());
    const diagnostic = vi.fn();
    const result = await runReceiptOcr(mockReceiptImage(), undefined, undefined, undefined, diagnostic);

    expect(result).toEqual(baseline);
    expect(result).toMatchObject({ shop_name: "Amber Market", purchased_at: "2026-07-25", total_amount: null });
    expect(diagnostic).toHaveBeenCalledOnce();
    const trace = diagnostic.mock.calls[0][0];
    expect(trace.passes).toContainEqual(expect.objectContaining({
      pass: "original", amount: null, evidence: "taxBaseInsufficientEvidence", decision: "noCandidate",
    }));
    expect(trace.passes).toContainEqual(expect.objectContaining({
      pass: "header", decision: "notUsedForTotal", recognitionMs: expect.any(Number),
    }));
    expect(trace.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(trace)).not.toMatch(/Amber Market|2026年|牛乳|raw_ocr_text/);
  });

  it("shows why two labeled errors beat a stronger single labeled amount", async () => {
    const diagnostic = vi.fn();
    for (const [text, confidence] of [["合計 ¥1000", 60], ["合計 ¥1000", 60], ["合計 ¥1200", 100]] as const) {
      recognize.mockResolvedValueOnce({ data: { text, confidence } });
    }
    recognize.mockResolvedValue({ data: { text: "", confidence: 0 } });

    const result = await runReceiptOcr(mockReceiptImage(), undefined, undefined, undefined, diagnostic);
    expect(result.total_amount).toBe(1000);
    const trace = diagnostic.mock.calls[0][0];
    expect(trace.rerunReasons).toContain("disagreement");
    expect(trace.selected.amount).toBe(1000);
    expect(trace.passes).toEqual(expect.arrayContaining([
      expect.objectContaining({ pass: "original", amount: 1000, votes: 2, score: 91, decision: "selected" }),
      expect.objectContaining({ pass: "binary", amount: 1200, votes: 1, score: 77, decision: "lowerScore" }),
    ]));
  });

  it("reports tied votes and shows that changing pass order changes the selected amount", async () => {
    for (const [first, second] of [[1200, 1000], [1000, 1200]]) {
      const diagnostic = vi.fn();
      recognize
        .mockResolvedValueOnce({ data: { text: `合計 ¥${first}`, confidence: 90 } })
        .mockResolvedValueOnce({ data: { text: `合計 ¥${second}`, confidence: 90 } })
        .mockResolvedValue({ data: { text: "", confidence: 0 } });

      const result = await runReceiptOcr(mockReceiptImage(), undefined, undefined, undefined, diagnostic);
      expect(result.total_amount).toBe(first);
      expect(diagnostic.mock.calls[0][0].passes).toContainEqual(expect.objectContaining({
        pass: "enhanced", amount: second, decision: "lostTie",
      }));
    }
  });

  it("keeps a same-line total followed by an unrelated three-digit number", () => {
    expect(extractTotalAmount("合計 ¥500\n100\nお預り ¥1000\nお釣り ¥500")).toBe(500);
    expect(extractTotalAmount("合計 ¥500\n100")).toBe(500);
    expect(extractTotalAmount("2数\n¥1200\n消費税\n:¥120\n合計\n¥1\n320")).toBe(1320);
  });

  it("separates a same-line tax breakdown from the total", () => {
    expect(extractTotalAmount("合計 1200 税額 ¥109")).toBe(1200);
    expect(extractTotalAmount("合計 1200 消費税 ¥109")).toBe(1200);
    expect(extractTotalAmount("合計（消費税込） ¥1200")).toBe(1200);
    expect(extractTotalAmount("合計（内税）￥1,200")).toBe(1200);
    expect(extractTotalAmount("合計 消費税込 1200 税額 ¥109")).toBe(1200);
  });

  it("reads a small adjacent total without a currency marker", () => {
    expect(extractTotalAmount("合計\n80")).toBe(80);
  });

  it("keeps independent repeated totals when cash equals the amount payable", () => {
    expect(extractTotalAmount("¥1000\n¥1000\n現金 ¥1000\nお釣り ¥0")).toBe(1000);
    expect(extractTotalAmount("¥1000\n現金\n¥1000\nお釣り ¥0")).toBeNull();
  });

  it("requires external tax evidence before adding tax to a subtotal", () => {
    expect(extractTotalAmount("税込小計 ¥1100\n消費税 ¥100\n合計 ¥1")).toBe(1);
    expect(extractTotalAmount("小計 ¥1100\n消費税 ¥100\n合計 ¥1")).toBe(1);
    expect(extractTotalAmount("税抜小計 ¥1100\n消費税 ¥110\n合計 ¥1")).toBe(1210);
    expect(extractTotalAmount("小計 ¥1100\n外消費税 ¥110\n合計 ¥1")).toBe(1210);
  });

  it("does not treat a repeated subtotal as the amount payable", () => {
    expect(extractTotalAmount("小計 ¥1000\n¥1000\n¥1000※")).toBeNull();
  });

  it("does not infer a total from an isolated item count below the label", () => {
    expect(extractTotalAmount("合計\n1\n商品 ¥1,200")).toBeNull();
  });

  it("keeps a standalone repeated amount but rejects a subtotal echoed in a tax breakdown", () => {
    expect(extractTotalAmount("¥646\n8%\n¥646\n(内消費税 ¥47)")).toBe(646);
    expect(extractTotalAmount("¥5,100\n¥510\n¥5,610\n(10%\n¥5,100)\n(税額 ¥510)")).toBeNull();
    expect(extractTotalAmount("¥646\n¥646\n¥670\n¥670")).toBeNull();
  });

  it("uses a nearby subtotal and tax to recover a truncated prefixed amount", () => {
    const diagnostic = vi.fn();
    expect(extractTotalCandidate("小計\n2数\n¥1,730\n消費税\n¥173\n合計 ¥1\n現金 ¥2,000\nお釣り ¥97", [], 90, diagnostic))
      .toEqual({ value: 1903, confidence: 90, evidence: "labeledTotal" });
    expect(diagnostic).toHaveBeenCalledWith("subtotalPlusTax");
    expect(extractTotalAmount("小計 ¥1000\n消費税 ¥100\n値引 ¥300\n合計 ¥80")).toBe(80);
    expect(extractTotalAmount("小計 ¥1000\n内消費税 ¥100\n合計 ¥1")).toBe(1);
    expect(extractTotalAmount("合計 ¥1")).toBe(1);
    expect(extractTotalAmount("合計 2 ¥1,200 お預り ¥2,000")).toBe(1200);
    expect(extractTotalAmount("合計 お預り ¥2,000")).toBeNull();
  });

  it("reconciles a printed gross amount with a split tax breakdown", () => {
    const text = "外\n¥780\n外\n¥780\n¥5,100\n¥510\n¥5,610\n(10% 対象\n¥5,100)\n(10%税額\n¥510)";
    expect(extractTotalAmount(text)).toBe(5610);
    expect(extractTotalAmount(text.replace("¥5,610", "¥5,601"))).toBeNull();
  });

  it("recovers a split reduced-rate tax base only with matching marked prices and tax", () => {
    const text = "おにぎり\n¥348軽\n¥398軽\n8 %対象\n\n¥746)\n¥55)";
    expect(extractTotalAmount(text)).toBe(746);
    expect(extractTotalAmount(text.replace("¥55)", "¥31)"))).toBeNull();
    expect(extractTotalAmount(text + "\n10%対象 ¥100")).toBeNull();
  });

  it("reads a currency amount separated from the total label by a blank OCR line", () => {
    expect(extractTotalAmount("合計\n\n¥16, 730\nお預り")).toBe(16730);
    expect(extractTotalAmount("合計\n\nお預り\n¥16,730")).toBeNull();
    expect(extractTotalAmount("合計\n\n¥5\n\n458\nお預り ¥6,058\nお釣り ¥600")).toBe(5458);
    expect(extractTotalAmount("合計 ¥5\nお預り ¥458")).toBe(5);
    expect(extractTotalAmount("合計 ¥1,200\n総額\n999")).toBe(1200);
  });

  it("requires corroboration for a tax base when products are present", () => {
    const items = "サンド ¥348\nお弁当 ¥398";
    const single = "8%対象 ¥746\n内消費税 ¥55";
    expect(extractTotalAmount([items, single].join("\n"))).toBe(746);
    expect(extractTotalAmount([items, single, "10%対象 ¥100"].join("\n"))).toBeNull();
    expect(extractTotalAmount([items, single, "値引 ¥50"].join("\n"))).toBeNull();
    expect(extractTotalAmount("10% 対 象 16,730\n内消費税 1,521\n修理 ¥2,000")).toBeNull();
  });

  it("does not let a bare adjacent amount disqualify other inferred evidence", async () => {
    const repeated = { data: { text: "¥1300\n¥1300", confidence: 90 } };
    recognize
      .mockResolvedValueOnce({ data: { text: "合計\n1200", confidence: 35 } })
      .mockResolvedValueOnce(repeated)
      .mockResolvedValueOnce(repeated)
      .mockResolvedValue({ data: { text: "", confidence: 0 } });
    const diagnostic = vi.fn();

    const result = await runReceiptOcr(mockReceiptImage(), undefined, undefined, undefined, diagnostic);

    expect(result.total_amount).toBe(1300);
    expect(diagnostic.mock.calls[0][0].passes).toContainEqual(expect.objectContaining({
      pass: "original", evidence: "adjacentLineLabel", decision: "lowerScore",
    }));
  });

  it("does not call a diagnostic consumer outside development", async () => {
    vi.stubEnv("DEV", false);
    try {
      const diagnostic = vi.fn();
      recognize.mockResolvedValue({ data: { text: "合計 ¥80", confidence: 95 } });
      const result = await runReceiptOcr(mockReceiptImage(), undefined, undefined, undefined, diagnostic);
      expect(result.total_amount).toBe(80);
      expect(diagnostic).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs the focused total pass when all high-confidence totals are inferred", async () => {
    const image = mockReceiptImage();
    recognize.mockResolvedValue({ data: { text: "合計\n¥755", confidence: 100 } });
    for (let pass = 0; pass < 6; pass += 1) {
      recognize.mockResolvedValueOnce({ data: { text: "牛乳 ¥198\nチーズ ¥198", confidence: 100 } });
    }

    const result = await runReceiptOcr(image);

    expect(recognize).toHaveBeenCalledTimes(7);
    expect(result.total_amount).toBe(755);
  });
});

describe("receipt OCR image sizing", () => {
  it("limits both the longest side and total pixel count", () => {
    const size = calculateReceiptImageSize(8000, 6000);

    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(3200);
    expect(size.width * size.height).toBeLessThanOrEqual(6_000_000);
  });

  it("does not enlarge an image already within the limits", () => {
    expect(calculateReceiptImageSize(1200, 900)).toEqual({
      width: 1200,
      height: 900,
    });
  });
});
