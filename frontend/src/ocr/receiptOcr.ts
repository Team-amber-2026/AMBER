import { createWorker, OEM, PSM } from "tesseract.js";
import type { LoggerMessage, Worker } from "tesseract.js";

import type { ClientOCRResult, ReceiptOCRResult } from "../types";
import {
  createSerialTaskQueue,
  raceWithAbort,
} from "../utils/serialTaskQueue";

type ProgressListener = (message: LoggerMessage) => void;
type FieldCandidate<T> = {
  value: T | null;
  confidence: number;
  evidence?: "labeledTotal" | "inferredTotal";
  shopNameConfidence?: { brand: number; branch: number };
  shopNameParts?: { brand: string; branch: string };
  shopNameHasBrand?: true;
  unverifiedBranchOcrConfidence?: number;
};
type ReceiptCandidate<T> = {
  candidate: FieldCandidate<T>;
  fromHeader?: boolean;
};
type ReceiptFieldVote<T> = FieldCandidate<T> & { value: T; fromHeader: boolean };

export type ReceiptImageCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
};

const totalKeywords = /(?:合\s*(?:計|言\s*[十ニ二])|言\s*[十ニ二]|お\s*買\s*上(?:げ)?\s*金\s*額|ご\s*請\s*求\s*額|現\s*計|総\s*額)/;
const datePattern = /(?<!\d)(?<year>20\d{2}|\d{2})\s*(?:\/|\.|-|年)\s*(?<month>\d{1,2})\s*(?:\/|\.|-|月)\s*(?<day>\d{1,2})(?:日)?(?!\d)/;
const currencyAmountPattern = /(?:¥|￥|\\|Y)\s*([0-9]{1,3}(?:[,.]\s?[0-9]{3})+|[0-9]+)/gi;
const plainAmountPattern = /(?<![0-9A-Za-z])([0-9]{1,3}(?:[,.]\s?[0-9]{3})+|[0-9]+)(?![0-9A-Za-z])/g;
const nonTotalAmountLine = /(?:現\s*金|お\s*預|預\s*り|釣|お\s*つ\s*り|消費\s*税|税\s*額|割引\s*前|小\s*計|前\s*合\s*計|税\s*抜(?:き)?|ポイント|マイル|残\s*高|獲\s*得|利用|使用|還\s*元|加\s*算)/;
const bareAmountLine = /^(?:[¥￥Y\\]\s*)?\d{1,3}(?:[,.]\s?\d{3})*(?:[,.]?\d+)?\s*(?:円)?(?:[※\-ー—~～])?$/;
const nonShopNameLine = /(?:単行本|領収書|領収証|レシート|商品名|品名|品目|明細|小計|税額|お預り|おつり|登録番号|適格請求書|[TＴ]\d{13}|ありがとう\s*ござい(?:ます|ました)?|(?:予め\s*)?ご了承ください(?:ませ)?|くださいませ|お電話|お問い合わせ|営業日|営業時間|午前|午後|させて頂いて|させていただいて|頂いております|いただいております)/;
const shopGreetingLine = /^(?:いらっしゃいませ|ようこそ|またのお越し)/;
const latinBrandPrefix = /^[A-Za-z0-9][A-Za-z0-9&.'’ -]*/;
const genericProductName = /^(?:牛乳|豆乳|食パン|パン|卵|たまご|ヨーグルト|チーズ|バナナ|おにぎり|弁当|お茶|水|ケーキ|菓子|米菓|飲料|ジュース|サラダ|惣菜|アイス|スープ|麺|肉|魚)$/;
// Keep enough pixels for small receipt characters. The previous 2200px limit
// could reduce a typical 3024x4032 phone photo to roughly 1650x2200.
const maxReceiptImageSide = 3200;
const maxReceiptImagePixels = 6_000_000;
const focusedReceiptImageSide = 4200;
const focusedReceiptImagePixels = 8_000_000;
const shopHeaderHeightRatio = 0.45;
const unverifiedBranchConfidence = 65;
const totalRegionStartRatio = 0.5;

let progressListener: ProgressListener | null = null;
let workerPromise: Promise<Worker> | null = null;
let recognitionPass = 0;
const enqueueOcr = createSerialTaskQueue();

function getWorker() {
  if (!workerPromise) {
    workerPromise = createWorker(["jpn", "eng"], OEM.LSTM_ONLY, {
      logger: (message) => {
        if (message.status !== "recognizing text") {
          progressListener?.({
            ...message,
            progress: message.progress * 0.1,
          });
          return;
        }
        const offset =
          recognitionPass === 1 ? 0.05 :
          recognitionPass === 2 ? 0.24 :
          recognitionPass === 3 ? 0.43 :
          recognitionPass === 4 ? 0.62 :
          recognitionPass === 5 ? 0.76 :
          recognitionPass === 6 ? 0.87 : 0.93;
        progressListener?.({
          ...message,
          progress: Math.min(1, Math.max(0, offset + Math.min(1, Math.max(0, message.progress)) * 0.2)),
        });
      },
    }).catch((error) => {
      workerPromise = null;
      throw error;
    });
  }
  return workerPromise;
}

const receiptOcrPasses = [
  "original", "enhanced", "binary", "header", "invertedHeader", "focusedBody", "focusedTotal",
] as const;

type TotalEvidence = "sameLineLabel" | "adjacentLineLabel" | "splitLineLabel" | "subtotalPlusTax" | "taxBase" | "repeatedAmount";
type TotalExtraction = TotalEvidence | "taxBaseInsufficientEvidence" | "multipleTaxRates" | "noEligibleAmount";

export type ReceiptTotalDiagnostic = {
  elapsedMs: number;
  passes: Array<{
    pass: typeof receiptOcrPasses[number];
    recognitionMs: number;
    status: "completed" | "failed";
    amount: number | null;
    confidence: number | null;
    evidence: TotalExtraction | null;
    rejectedTaxBaseAmounts: number[];
    votes: number | null;
    score: number | null;
    decision: "selected" | "lowerScore" | "lostTie" | "inferredExcludedByLabel" | "noCandidate" | "notUsedForTotal" | "recognitionFailed";
  }>;
  rerunReasons: Array<"noLabel" | "lowConfidence" | "disagreement">;
  selected: { amount: number | null; confidence: number };
};

export function runReceiptOcr(
  image: File,
  onProgress?: ProgressListener,
  signal?: AbortSignal,
  crop?: ReceiptImageCrop,
  onTotalDiagnostic?: (diagnostic: ReceiptTotalDiagnostic) => void,
): Promise<ReceiptOCRResult> {
  return enqueueOcr(
    () => runReceiptOcrExclusive(image, onProgress, signal, crop,
      import.meta.env.DEV ? onTotalDiagnostic : undefined),
    signal,
  );
}

async function runReceiptOcrExclusive(
  image: File,
  onProgress?: ProgressListener,
  signal?: AbortSignal,
  crop?: ReceiptImageCrop,
  onTotalDiagnostic?: (diagnostic: ReceiptTotalDiagnostic) => void,
): Promise<ReceiptOCRResult> {
  const startedAt = onTotalDiagnostic ? performance.now() : 0;
  const timings = new Map<number, { recognitionMs: number; status: "completed" | "failed" }>();
  const details = new Map<number, { candidate: FieldCandidate<number>; evidence: TotalExtraction; rejectedTaxBaseAmounts: number[] }>();

  function recognize(ocrWorker: Worker, ...args: Parameters<Worker["recognize"]>) {
    if (!onTotalDiagnostic) return ocrWorker.recognize(...args);
    const pass = recognitionPass;
    const started = performance.now();
    return ocrWorker.recognize(...args).then(
      (result) => {
        timings.set(pass, { recognitionMs: performance.now() - started, status: "completed" });
        return result;
      },
      (error: unknown) => {
        timings.set(pass, { recognitionMs: performance.now() - started, status: "failed" });
        throw error;
      },
    );
  }

  function totalFromPass(pass: number, ...args: [string, OCRLine[], number]) {
    let evidence: TotalExtraction = "noEligibleAmount";
    let rejectedTaxBaseAmounts: number[] = [];
    const candidate = extractTotalCandidate(...args, onTotalDiagnostic ? (reason, amounts) => {
      evidence = reason;
      rejectedTaxBaseAmounts = amounts ?? [];
    } : undefined);
    if (onTotalDiagnostic) details.set(pass, { candidate, evidence, rejectedTaxBaseAmounts });
    return candidate;
  }

  progressListener = onProgress ?? null;
  let preparedImage: HTMLCanvasElement | null = null;
  let binaryImage: HTMLCanvasElement | null = null;
  let headerImage: HTMLCanvasElement | null = null;
  let invertedHeaderImage: HTMLCanvasElement | null = null;
  let focusedBodyImage: HTMLCanvasElement | null = null;
  let focusedTotalImage: HTMLCanvasElement | null = null;
  let worker: Worker | null = null;
  const handleAbort = () => {
    if (!worker) {
      return;
    }
    workerPromise = null;
    void worker.terminate().catch(() => undefined);
  };

  try {
    throwIfAborted(signal);
    worker = await raceWithAbort(getWorker(), signal);
    throwIfAborted(signal);
    signal?.addEventListener("abort", handleAbort, { once: true });
    preparedImage = await prepareReceiptImage(image, crop);
    throwIfAborted(signal);
    await raceWithAbort(
      worker.setParameters({
        tessedit_pageseg_mode: PSM.AUTO,
        preserve_interword_spaces: "0",
      }),
      signal,
    );
    recognitionPass = 1;
    const originalResult = await raceWithAbort(
      recognize(worker,
        preparedImage,
        {},
        { text: true, blocks: true },
      ),
      signal,
    );
    throwIfAborted(signal);

    let enhancedResult: Tesseract.RecognizeResult | null = null;
    try {
      enhanceReceiptImage(preparedImage);
      await raceWithAbort(
        worker.setParameters({
          // Receipt text is usually arranged as one vertical column. SINGLE_BLOCK
          // tends to merge nearby lines, especially on narrow mobile photos.
          tessedit_pageseg_mode: PSM.SINGLE_COLUMN,
          preserve_interword_spaces: "1",
          user_defined_dpi: "300",
        }),
        signal,
      );
      recognitionPass = 2;
      enhancedResult = await raceWithAbort(
        recognize(worker,
          preparedImage,
          { rotateAuto: true },
          { text: true, blocks: true },
        ),
        signal,
      );
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      // The original pass remains usable if browser image preprocessing or
      // the second recognition pass is unavailable.
    } finally {
      if (!signal?.aborted) {
        try {
          await raceWithAbort(
            worker.setParameters({
              tessedit_pageseg_mode: PSM.AUTO,
              preserve_interword_spaces: "0",
            }),
            signal,
          );
        } catch {
          // The next run configures the page segmentation mode again.
        }
      }
    }
    throwIfAborted(signal);

    let binaryResult: Tesseract.RecognizeResult | null = null;
    try {
      // A separate binary pass helps with faint thermal-printer text and
      // uneven paper backgrounds without sacrificing the original pass.
      binaryImage = copyCanvas(preparedImage);
      binarizeReceiptImage(binaryImage);
      await raceWithAbort(
        worker.setParameters({
          tessedit_pageseg_mode: PSM.SPARSE_TEXT,
          preserve_interword_spaces: "1",
          user_defined_dpi: "300",
        }),
        signal,
      );
      recognitionPass = 3;
      binaryResult = await raceWithAbort(
        recognize(worker, binaryImage, {}, { text: true, blocks: true }),
        signal,
      );
      releaseReceiptCanvas(binaryImage);
      binaryImage = null;
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      // The original and grayscale passes remain usable if binarization fails.
    }

    if (!signal?.aborted) {
      try {
        await raceWithAbort(
          worker.setParameters({
            tessedit_pageseg_mode: PSM.AUTO,
            preserve_interword_spaces: "0",
          }),
          signal,
        );
      } catch {
        // The header pass configures its own parameters below.
      }
    }
    throwIfAborted(signal);

    let headerResult: Tesseract.RecognizeResult | null = null;
    let invertedHeaderResult: Tesseract.RecognizeResult | null = null;
    try {
      // Re-read the header from the source image instead of the already
      // resized full receipt. This preserves logo and small branch-name pixels
      // on long receipts.
      headerImage = await prepareReceiptRegion(
        image,
        crop,
        { x: 0, y: 0, width: 1, height: shopHeaderHeightRatio },
        { maxSide: focusedReceiptImageSide, maxPixels: focusedReceiptImagePixels },
      );
      await raceWithAbort(
        worker.setParameters({
          tessedit_pageseg_mode: PSM.AUTO,
          preserve_interword_spaces: "1",
          user_defined_dpi: "300",
        }),
        signal,
      );
      recognitionPass = 4;
      headerResult = await raceWithAbort(
        recognize(worker, headerImage, {}, { text: true, blocks: true }),
        signal,
      );

      // Store logos and names are sometimes white text inside a black label.
      // Tesseract is much more reliable after converting that negative text
      // into dark text on a light background.
      invertedHeaderImage = copyCanvas(headerImage);
      invertReceiptImage(invertedHeaderImage);
      binarizeReceiptImage(invertedHeaderImage);
      await raceWithAbort(
        worker.setParameters({
          tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
          preserve_interword_spaces: "1",
          user_defined_dpi: "300",
        }),
        signal,
      );
      recognitionPass = 5;
      invertedHeaderResult = await raceWithAbort(
        recognize(worker, invertedHeaderImage, {}, { text: true, blocks: true }),
        signal,
      );
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      // Full-page recognition remains usable if the header pass is unavailable.
    } finally {
      if (!signal?.aborted) {
        try {
          await raceWithAbort(
            worker.setParameters({
              tessedit_pageseg_mode: PSM.AUTO,
              preserve_interword_spaces: "0",
            }),
            signal,
          );
        } catch {
          // The next run configures the page segmentation mode again.
        }
      }
    }
    throwIfAborted(signal);

    const originalText = originalResult.data.text.trim();
    const enhancedText = enhancedResult?.data.text.trim() ?? "";
    const binaryText = binaryResult?.data.text.trim() ?? "";
    const headerText = headerResult?.data.text.trim() ?? "";
    const invertedHeaderText = invertedHeaderResult?.data.text.trim() ?? "";
    const originalLines = extractLines(
      originalResult.data,
      originalText,
      preparedImage.height,
      0,
      preparedImage.height,
      preparedImage.width,
    );
    const enhancedLines = enhancedResult
      ? extractLines(
        enhancedResult.data,
        enhancedText,
        preparedImage.height,
        0,
        preparedImage.height,
        preparedImage.width,
      )
      : [];
    const binaryLines = binaryResult
      ? extractLines(
        binaryResult.data,
        binaryText,
        preparedImage.height,
        0,
        preparedImage.height,
        preparedImage.width,
      )
      : [];
    const headerLines = headerResult
      ? extractLines(
        headerResult.data,
        headerText,
        headerImage ? headerImage.height / shopHeaderHeightRatio : preparedImage.height,
        0,
        headerImage?.height ?? 0,
        headerImage?.width ?? preparedImage.width,
      )
      : [];
    const invertedHeaderLines = invertedHeaderResult
      ? extractLines(
        invertedHeaderResult.data,
        invertedHeaderText,
        invertedHeaderImage
          ? invertedHeaderImage.height / shopHeaderHeightRatio
          : preparedImage.height,
        0,
        invertedHeaderImage?.height ?? 0,
        invertedHeaderImage?.width ?? preparedImage.width,
      )
      : [];
    releaseReceiptCanvas(headerImage);
    releaseReceiptCanvas(invertedHeaderImage);
    headerImage = null;
    invertedHeaderImage = null;
    let focusedBodyText = "";
    let focusedBodyLines: OCRLine[] = [];
    let focusedBodyConfidence = 0;
    if (shouldReanalyzeReceiptBody([originalLines, enhancedLines, binaryLines])) {
      try {
        focusedBodyImage = await prepareReceiptRegion(
          image,
          crop,
          { x: 0, y: 0.18, width: 1, height: 0.65 },
          { maxSide: focusedReceiptImageSide, maxPixels: focusedReceiptImagePixels },
        );
        await raceWithAbort(
          worker.setParameters({
            tessedit_pageseg_mode: PSM.SINGLE_COLUMN,
            preserve_interword_spaces: "1",
            user_defined_dpi: "300",
          }),
          signal,
        );
        recognitionPass = 6;
        const focusedBodyResult = await raceWithAbort(
          recognize(worker, focusedBodyImage, {}, { text: true, blocks: true }),
          signal,
        );
        focusedBodyText = focusedBodyResult.data.text.trim();
        focusedBodyConfidence = focusedBodyResult.data.confidence;
        focusedBodyLines = extractLines(
          focusedBodyResult.data,
          focusedBodyText,
          focusedBodyImage.height,
          0,
          focusedBodyImage.height,
          focusedBodyImage.width,
        ).map((line) => ({
          ...line,
          top: 0.18 + (line.top ?? 0) * 0.65,
        }));
        releaseReceiptCanvas(focusedBodyImage);
        focusedBodyImage = null;
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        // Keep the existing full-page OCR when the focused body pass fails.
      } finally {
        if (!signal?.aborted) {
          try {
            await raceWithAbort(
              worker.setParameters({
                tessedit_pageseg_mode: PSM.AUTO,
                preserve_interword_spaces: "0",
              }),
              signal,
            );
          } catch {
            // The next OCR pass configures its own page segmentation mode.
          }
        }
      }
    }
    const baseRawText = chooseRawOcrText([
      { text: originalText, confidence: originalResult.data.confidence },
      ...(enhancedResult
        ? [{ text: enhancedText, confidence: enhancedResult.data.confidence }]
        : []),
      ...(binaryResult
        ? [{ text: binaryText, confidence: binaryResult.data.confidence }]
        : []),
    ]);
    // Add only product rows missing from the selected full-page pass. The
    // line-level deduplication keeps the focused pass from reintroducing the
    // duplicate receipt text that the UI previously showed.
    const rawText = mergeReceiptOcrText(baseRawText, getReceiptBodyTexts(focusedBodyLines));
    const fullPageConfidences = [
      originalResult.data.confidence,
      ...(enhancedResult ? [enhancedResult.data.confidence] : []),
      ...(binaryResult ? [binaryResult.data.confidence] : []),
    ];
    const confidence = fullPageConfidences.reduce((sum, value) => sum + value, 0)
      / fullPageConfidences.length;
    // Candidate selection is field-specific. Agreement across independent
    // preprocessing passes is stronger evidence than one high OCR confidence
    // value, and header candidates get an explicit layout bonus for shop names.
    const shopCandidate = resolveShopName([
      { candidate: extractShopNameCandidate(originalLines) },
      ...(enhancedLines.length > 0
        ? [{ candidate: extractShopNameCandidate(enhancedLines) }]
        : []),
      ...(binaryLines.length > 0
        ? [{ candidate: extractShopNameCandidate(binaryLines) }]
        : []),
      ...(headerLines.length > 0
        ? [{ candidate: extractShopNameCandidate(headerLines), fromHeader: true }]
        : []),
      ...(invertedHeaderLines.length > 0
        ? [{ candidate: extractShopNameCandidate(invertedHeaderLines), fromHeader: true }]
        : []),
    ]);
    const dateCandidate = resolveReceiptFieldCandidate([
      { candidate: extractDateCandidate(originalText, originalLines, originalResult.data.confidence) },
      ...(enhancedResult
        ? [{ candidate: extractDateCandidate(enhancedText, enhancedLines, enhancedResult.data.confidence) }]
        : []),
      ...(binaryResult
        ? [{ candidate: extractDateCandidate(binaryText, binaryLines, binaryResult.data.confidence) }]
        : []),
      ...(focusedBodyText
        ? [{ candidate: extractDateCandidate(focusedBodyText, focusedBodyLines, focusedBodyConfidence) }]
        : []),
    ]);
    const totalCandidateEntries: ReceiptCandidate<number>[] = [
      { candidate: totalFromPass(1, originalText, originalLines, originalResult.data.confidence) },
      ...(enhancedResult
        ? [{ candidate: totalFromPass(2, enhancedText, enhancedLines, enhancedResult.data.confidence) }]
        : []),
      ...(binaryResult
        ? [{ candidate: totalFromPass(3, binaryText, binaryLines, binaryResult.data.confidence) }]
        : []),
      ...(focusedBodyText
        ? [{ candidate: totalFromPass(6, focusedBodyText, focusedBodyLines, focusedBodyConfidence) }]
        : []),
    ];
    let totalCandidate = resolveReceiptFieldCandidate(totalCandidateEntries);

    // Re-read the total from the source image when no pass found a labeled
    // total, when confidence is low, or when passes disagree.
    const noLabel = !totalCandidateEntries.some(({ candidate }) => candidate.evidence === "labeledTotal");
    const lowConfidence = totalCandidate.confidence < 75;
    const disagreement = hasCandidateDisagreement(totalCandidateEntries);
    if (noLabel || lowConfidence || disagreement) {
      try {
        focusedTotalImage = await prepareReceiptRegion(
          image,
          crop,
          { x: 0, y: totalRegionStartRatio, width: 1, height: 1 - totalRegionStartRatio },
          { maxSide: focusedReceiptImageSide, maxPixels: focusedReceiptImagePixels },
        );
        await raceWithAbort(
          worker.setParameters({
            tessedit_pageseg_mode: PSM.SPARSE_TEXT,
            preserve_interword_spaces: "1",
            user_defined_dpi: "300",
          }),
          signal,
        );
        recognitionPass = 7;
        const focusedTotalResult = await raceWithAbort(
          recognize(worker, focusedTotalImage, {}, { text: true, blocks: true }),
          signal,
        );
        const focusedTotalText = focusedTotalResult.data.text.trim();
        const focusedTotalLines = extractLines(
          focusedTotalResult.data,
          focusedTotalText,
          focusedTotalImage.height,
          0,
          focusedTotalImage.height,
          focusedTotalImage.width,
        );
        releaseReceiptCanvas(focusedTotalImage);
        focusedTotalImage = null;
        totalCandidate = resolveReceiptFieldCandidate([
          ...totalCandidateEntries,
          {
            candidate: totalFromPass(7,
              focusedTotalText,
              focusedTotalLines,
              focusedTotalResult.data.confidence,
            ),
          },
        ]);
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        // Keep the full-page candidate if the focused pass is unavailable.
      } finally {
        if (!signal?.aborted) {
          try {
            await raceWithAbort(
              worker.setParameters({
                tessedit_pageseg_mode: PSM.AUTO,
                preserve_interword_spaces: "0",
              }),
              signal,
            );
          } catch {
            // The next OCR run configures the page segmentation mode again.
          }
        }
      }
    }

    if (onTotalDiagnostic) {
      const diagnostic = buildTotalDiagnostic(timings, details, totalCandidate);
      const rerunReasons: ReceiptTotalDiagnostic["rerunReasons"] = [];
      if (noLabel) rerunReasons.push("noLabel");
      if (lowConfidence) rerunReasons.push("lowConfidence");
      if (disagreement) rerunReasons.push("disagreement");
      try {
        onTotalDiagnostic({
          elapsedMs: performance.now() - startedAt,
          passes: diagnostic,
          rerunReasons,
          selected: { amount: totalCandidate.value, confidence: totalCandidate.confidence },
        });
      } catch {
        // A local diagnostic consumer cannot change the OCR result.
      }
    }

    return {
      shop_name: shopCandidate.value,
      purchased_at: dateCandidate.value,
      total_amount: totalCandidate.value,
      raw_ocr_text: rawText,
      confidence,
      field_confidence: {
        shop_name: shopCandidate.confidence,
        purchased_at: dateCandidate.confidence,
        total_amount: totalCandidate.confidence,
      },
      engine: "tesseract.js",
    };
  } finally {
    signal?.removeEventListener("abort", handleAbort);
    if (preparedImage) {
      preparedImage.width = 0;
      preparedImage.height = 0;
    }
    if (binaryImage) {
      binaryImage.width = 0;
      binaryImage.height = 0;
    }
    if (headerImage) {
      headerImage.width = 0;
      headerImage.height = 0;
    }
    if (invertedHeaderImage) {
      invertedHeaderImage.width = 0;
      invertedHeaderImage.height = 0;
    }
    if (focusedBodyImage) {
      focusedBodyImage.width = 0;
      focusedBodyImage.height = 0;
    }
    if (focusedTotalImage) {
      focusedTotalImage.width = 0;
      focusedTotalImage.height = 0;
    }
    recognitionPass = 0;
    if (progressListener === onProgress) {
      progressListener = null;
    }
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("OCR解析を中止しました。", "AbortError");
  }
}

function releaseReceiptCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) {
    return;
  }
  canvas.width = 0;
  canvas.height = 0;
}

function chooseRawOcrText(candidates: Array<{ text: string; confidence: number }>) {
  const available = candidates.filter((candidate) => candidate.text.trim().length > 0);
  if (available.length === 0) {
    return "";
  }

  const scored = available.map((candidate, index) => ({
    candidate,
    index,
    score: scoreRawOcrText(candidate.text, candidate.confidence),
  })).sort((left, right) =>
    right.score - left.score || left.index - right.index,
  );
  return scored[0].candidate.text.trim();
}

function scoreRawOcrText(text: string, confidence: number) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const japaneseCount = (text.match(/[ぁ-ゖァ-ヶ一-龯々〆ヵヶ]/g) ?? []).length;
  const currencyCount = countReceiptCurrencyTokens([text]);
  const noiseCount = lines.filter((line) => /^[A-Za-z]{1,2}$/.test(line)).length;
  return (
    confidence * 0.65 +
    Math.min(24, lines.length * 1.4) +
    Math.min(24, japaneseCount * 0.12) +
    currencyCount * 5 -
    noiseCount * 8
  );
}

function countReceiptCurrencyTokens(texts: string[]) {
  return texts.reduce(
    (count, text) => count + (text.match(/(?:¥|￥|\\|Y)\s*[0-9]/gi)?.length ?? 0),
    0,
  );
}

export function shouldReanalyzeReceiptBody(lineSets: OCRLine[][]) {
  const availableSets = lineSets.filter((lines) => lines.length > 0);
  if (availableSets.length === 0) {
    return true;
  }

  const bodySets = availableSets.map(getReceiptBodyTexts);
  const maxLineCount = Math.max(...bodySets.map((lines) => lines.filter(Boolean).length));
  const maxCurrencyCount = Math.max(...bodySets.map(countReceiptCurrencyTokens));
  const maxProductRowCount = Math.max(
    ...bodySets.map((lines) => extractReceiptProductRows(lines).length),
  );

  // A page can contain many metadata/tax lines and still omit every product
  // name. Require at least one plausible product + amount row before skipping
  // the high-resolution body pass.
  return maxLineCount < 10 || maxCurrencyCount < 3 || maxProductRowCount === 0;
}

function getReceiptBodyTexts(lines: OCRLine[]) {
  // Leave gaps so product names and amounts cannot pair across excluded lines.
  return lines.map(({ text, top }) =>
    top === undefined || (top >= 0.18 && top <= 0.83) ? text : "",
  );
}

function isReceiptProductName(name: string) {
  return name.length >= 2 &&
    /[A-Za-zぁ-ゖァ-ヶ一-龯々〆ヵヶ]/.test(name) &&
    !totalKeywords.test(name) &&
    !/(?:値引き|小計|消費税|税率|対象|点数)/.test(name) &&
    !/^(?:TEL\b|FAX\b|電話|現金|お?預[りか]|お?釣り|おつり|郵便番号|取引番号|登録番号|領収[書証]$|レシート$)/i.test(name) &&
    !/^\d+\s*(?:個|点|品|件)$/.test(name) &&
    !extractPurchasedAt(name);
}

function parseReceiptProductPrice(text: string) {
  const markedPrice = [...text.matchAll(/(?:[¥\\]|(?<![A-Za-z])Y)\s*(\d{1,3}(?:[,.]\s?\d{3})+|\d+)/gi)].at(-1);
  const match = markedPrice ?? /(\d{1,3}(?:[,.]\s?\d{3})+|\d+)\s*(円)?(?:\s*[※*)])?$/.exec(text);
  if (!match) {
    return null;
  }

  const prefix = text.slice(0, match.index);
  const [token, digits, yen] = match;
  // Require a separator for a bare price so a number attached to a name stays part of it.
  if (!markedPrice && (/[\d,.+-]$/.test(prefix) || (prefix && !yen && !/\s$/.test(prefix)))) {
    return null;
  }

  // Keep any quantity printed after a marked price in the product identity.
  const suffix = text.slice(prefix.length + token.length).replace(/^\s*円/, "").trim();
  const nameSuffix = /^(?:[※*)]|\((?:税込|税抜)\)|税込|税抜|\s)*$/.test(suffix) ? "" : suffix;
  const name = `${prefix.trim()} ${nameSuffix}`.trim();
  const amount = Number(digits.replace(/[\s,.]/g, ""));
  return Number.isSafeInteger(amount) && amount > 0
    ? { name, amount, hasPriceEvidence: Boolean(markedPrice || yen) }
    : null;
}

function extractReceiptProductRows(lines: string[]) {
  const normalizedLines = lines.map((line) => line.normalize("NFKC").trim());
  const prices = normalizedLines.map(parseReceiptProductPrice);
  const rows: Array<{
    lineIndex: number;
    name: string;
    printedName: string;
    amount: number;
    text: string;
    hasPriceEvidence: boolean;
  }> = [];

  for (const [index, line] of normalizedLines.entries()) {
    const inlinePrice = prices[index];
    const name = inlinePrice?.name ?? line;
    if (!isReceiptProductName(name)) {
      continue;
    }

    const nextPrice = prices[index + 1];
    const price = inlinePrice ?? (nextPrice?.name === "" ? nextPrice : null);
    if (price) {
      const normalizedName = name.replace(/\s+/g, "").toLowerCase();
      const text = lines[index].trim();
      rows.push({
        lineIndex: index,
        name: normalizedName,
        printedName: name,
        amount: price.amount,
        text: inlinePrice ? text : `${text}\n${lines[index + 1].trim()}`,
        hasPriceEvidence: price.hasPriceEvidence || !inlinePrice,
      });
    }
  }

  return rows;
}

export function mergeReceiptOcrText(baseText: string, supplementalLines: string[]) {
  const baseLines = baseText.split(/\r?\n/).map((line) => line.trim());
  const result = baseLines.filter(Boolean);
  const baseRows = extractReceiptProductRows(baseLines);
  const exactMatches = new Set<number>();

  // Reserve exact matches across the entire supplemental pass before matching OCR variants.
  const remainingRows = extractReceiptProductRows(supplementalLines).filter((row) => {
    const index = baseRows.findIndex((baseRow, baseIndex) =>
      !exactMatches.has(baseIndex) && baseRow.amount === row.amount && baseRow.name === row.name,
    );
    if (index < 0) {
      return true;
    }
    exactMatches.add(index);
    return false;
  });

  const similarCandidates = remainingRows.map((row) => baseRows.flatMap((baseRow, index) =>
    !exactMatches.has(index) &&
    baseRow.amount === row.amount &&
    differsByKanaVoicing(baseRow.name, row.name) ? [index] : [],
  ));
  const similarMatches = new Map<number, number>();

  function matchSimilarRow(rowIndex: number, visited: Set<number>): boolean {
    for (const baseIndex of similarCandidates[rowIndex]) {
      if (visited.has(baseIndex)) {
        continue;
      }
      visited.add(baseIndex);
      // Move an earlier match to another compatible row when both can be retained.
      const previousRow = similarMatches.get(baseIndex);
      if (previousRow === undefined || matchSimilarRow(previousRow, visited)) {
        similarMatches.set(baseIndex, rowIndex);
        return true;
      }
    }
    return false;
  }

  for (const [index, row] of remainingRows.entries()) {
    if (!matchSimilarRow(index, new Set())) {
      result.push(row.text);
    }
  }

  return result.join("\n");
}

function differsByKanaVoicing(left: string, right: string) {
  // Keep short names distinct. In a longer name, accept only one changed voicing mark.
  if (left.length !== right.length || (left.match(/\p{L}/gu)?.length ?? 0) < 8) {
    return false;
  }

  let foundDifference = false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] === right[index]) {
      continue;
    }
    if (foundDifference || stripKanaVoicing(left[index]) !== stripKanaVoicing(right[index])) {
      return false;
    }
    foundDifference = true;
  }
  return foundDifference;
}

function stripKanaVoicing(character: string) {
  return character.normalize("NFD").replace(/[\u3099\u309A]/g, "");
}

export type OCRLine = {
  text: string;
  confidence: number;
  top?: number;
  estimatedTop?: boolean;
  height?: number;
  left?: number;
  right?: number;
};

function extractLines(
  data: Tesseract.Page,
  rawText: string,
  pageHeight: number,
  yOffset = 0,
  regionHeight = pageHeight,
  pageWidth = pageHeight,
): OCRLine[] {
  const detectedLines = (data.blocks ?? [])
    .flatMap((block) => block.paragraphs.flatMap((paragraph) => paragraph.lines))
    .filter((line) => line.text.trim());
  const estimateTop = (index: number, lineCount: number) =>
    (yOffset + (index / lineCount) * regionHeight) / pageHeight;

  if (detectedLines.length > 0) {
    return detectedLines.map(({ text, confidence, bbox }, index) => {
      const hasVerticalPosition = bbox && Number.isFinite(bbox.y0);
      return {
        text: text.trim(),
        confidence,
        top: hasVerticalPosition
          ? (yOffset + bbox.y0) / pageHeight
          : estimateTop(index, detectedLines.length),
        estimatedTop: !hasVerticalPosition,
        height: hasVerticalPosition && Number.isFinite(bbox.y1) ? bbox.y1 - bbox.y0 : undefined,
        left: bbox && Number.isFinite(bbox.x0) ? bbox.x0 / pageWidth : undefined,
        right: bbox && Number.isFinite(bbox.x1) ? bbox.x1 / pageWidth : undefined,
      };
    });
  }

  const rawLines = rawText
    .split(/\r?\n/)
    .map((text) => text.trim())
    .filter((line) => line.length > 0);
  return rawLines.map((line, index) => ({
    text: line,
    confidence: data.confidence,
    top: estimateTop(index, rawLines.length),
    estimatedTop: true,
  }));
}

function areShopLinesHorizontallyAligned(left: OCRLine, right: OCRLine): boolean | undefined {
  if (left === right) {
    return true;
  }
  const leftStart = left.left;
  const leftEnd = left.right;
  const rightStart = right.left;
  const rightEnd = right.right;
  if (
    leftStart === undefined ||
    leftEnd === undefined ||
    rightStart === undefined ||
    rightEnd === undefined ||
    !Number.isFinite(leftStart) ||
    !Number.isFinite(leftEnd) ||
    !Number.isFinite(rightStart) ||
    !Number.isFinite(rightEnd)
  ) {
    return undefined;
  }
  const leftCenter = (leftStart + leftEnd) / 2;
  const rightCenter = (rightStart + rightEnd) / 2;
  return Math.abs(leftCenter - rightCenter) <= 0.25;
}

type ShopLine = OCRLine & { index: number; top: number; score: number; estimatedTop: boolean };

function canPairShopLines(brand: ShopLine, branch: ShopLine) {
  const aligned = areShopLinesHorizontallyAligned(brand, branch);
  if (aligned === false) {
    return false;
  }
  const adjacent = brand.index + 1 === branch.index;
  // Estimated positions give only line order. Use the preceding line when either axis is missing.
  if (brand.estimatedTop || branch.estimatedTop) {
    return adjacent;
  }
  return brand.top < branch.top && branch.top - brand.top <= 0.12 && (aligned ?? adjacent);
}

export function extractShopName(lines: OCRLine[]) {
  return extractShopNameCandidate(lines).value;
}

function resolveShopName(entries: ReceiptCandidate<string>[]): FieldCandidate<string> {
  const selected = resolveReceiptFieldCandidate(entries, {
    matches: areSimilarShopCandidates,
    select: selectShopRepresentation,
  });
  if (!selected.value || !isJapaneseBrandLine(selected.value)) {
    return selected;
  }

  // Compare only the passes that read each longer name. A prefix-only pass
  // does not support any particular branch or verify the name boundary.
  const longerReadings = new Map<string, ReceiptFieldVote<string>[]>();
  for (const { candidate, fromHeader = false } of entries) {
    if (!candidate.value || candidate.shopNameParts ||
        !getCorroboratedJapaneseBranch(candidate.value, selected.value)) {
      continue;
    }
    const key = normalizeReceiptFieldValue(candidate.value);
    const votes = longerReadings.get(key) ?? [];
    votes.push({
      value: candidate.value,
      confidence: candidate.unverifiedBranchOcrConfidence ?? candidate.confidence,
      fromHeader,
    });
    longerReadings.set(key, votes);
  }

  const [best, runnerUp] = [...longerReadings.values()].map((votes) => {
    const representative = votes.reduce(
      (current, vote) => vote.confidence > current.confidence ? vote : current,
    );
    return { value: representative.value, ...scoreReceiptFieldVotes(votes) };
  }).sort((left, right) => right.score - left.score);
  if (!best) {
    return selected;
  }
  return {
    value: best.score === runnerUp?.score ? selected.value : best.value,
    confidence: Math.min(unverifiedBranchConfidence, selected.confidence, best.confidence),
  };
}

function resolveReceiptFieldCandidate<T extends string | number>(
  entries: ReceiptCandidate<T>[],
  spelling?: {
    matches: (left: ReceiptFieldVote<T>, right: ReceiptFieldVote<T>) => boolean;
    select: (votes: ReceiptFieldVote<T>[]) => FieldCandidate<T>;
  },
): FieldCandidate<T> {
  // Repeated estimates should contribute no votes once a pass reads a total label.
  const labeledTotals = entries.filter(({ candidate }) => candidate.evidence === "labeledTotal");
  const votingEntries = labeledTotals.length > 0 ? labeledTotals : entries;
  const groups = new Map<string, ReceiptFieldVote<T>[]>();

  for (const { candidate, fromHeader = false } of votingEntries) {
    const { value } = candidate;
    if (value === null) {
      continue;
    }

    const vote = { ...candidate, value, fromHeader };
    const key = normalizeReceiptFieldValue(value);
    const exactGroup = groups.get(key);
    const group = exactGroup ?? (spelling
      ? [...groups.values()].find((votes) =>
        votes.every((otherVote) => spelling.matches(otherVote, vote)),
      )
      : undefined);
    if (group) {
      group.push(vote);
    } else {
      groups.set(key, [vote]);
    }
  }

  const selected = [...groups.values()].map((votes) => ({
    votes,
    ...scoreReceiptFieldVotes(votes),
  })).sort((left, right) => right.score - left.score)[0];
  if (!selected) {
    return { value: null, confidence: 0 };
  }
  return spelling?.select(selected.votes) ?? { value: selected.votes[0].value, confidence: selected.confidence };
}

function buildTotalDiagnostic(
  timings: Map<number, { recognitionMs: number; status: "completed" | "failed" }>,
  details: Map<number, { candidate: FieldCandidate<number>; evidence: TotalExtraction; rejectedTaxBaseAmounts: number[] }>,
  selected: FieldCandidate<number>,
): ReceiptTotalDiagnostic["passes"] {
  const candidates = [...details.values()].map(({ candidate }) => candidate);
  const hasLabel = candidates.some(({ evidence }) => evidence === "labeledTotal");
  const voting = candidates.filter(({ value, evidence }) =>
    value !== null && (!hasLabel || evidence === "labeledTotal"));
  function groupScore(amount: number) {
    const votes = voting.filter(({ value }) => value === amount);
    return {
      votes: votes.length,
      score: scoreReceiptFieldVotes(votes.map(({ confidence }) => ({ confidence, fromHeader: false }))).score,
    };
  }

  return [...timings].map(([pass, timing]) => {
    const detail = details.get(pass);
    const amount = detail?.candidate.value ?? null;
    const row: ReceiptTotalDiagnostic["passes"][number] = {
      pass: receiptOcrPasses[pass - 1],
      ...timing,
      amount,
      confidence: detail?.candidate.confidence ?? null,
      evidence: detail?.evidence ?? null,
      rejectedTaxBaseAmounts: detail?.rejectedTaxBaseAmounts ?? [],
      votes: null,
      score: null,
      decision: "notUsedForTotal",
    };
    if (timing.status === "failed") row.decision = "recognitionFailed";
    else if (detail && amount === null) row.decision = "noCandidate";
    else if (detail && amount !== null) {
      if (hasLabel && detail.candidate.evidence !== "labeledTotal") {
        row.decision = "inferredExcludedByLabel";
      } else {
        const { votes, score } = groupScore(amount);
        row.votes = votes;
        row.score = score;
        if (amount === selected.value) row.decision = "selected";
        else if (selected.value !== null && score === groupScore(selected.value).score) row.decision = "lostTie";
        else row.decision = "lowerScore";
      }
    }
    return row;
  });
}

function normalizeReceiptFieldValue(value: string | number) {
  return typeof value === "string"
    ? value.normalize("NFKC").replace(/\s+/g, "").toLocaleLowerCase()
    : String(value);
}

function scoreReceiptFieldVotes(votes: Array<{ confidence: number; fromHeader: boolean }>) {
  const supportCount = votes.length;
  const averageConfidence = votes.reduce((sum, vote) => sum + vote.confidence, 0) / supportCount;
  const headerCount = votes.filter((vote) => vote.fromHeader).length;
  // Agreement reinforces OCR confidence and header passes carry layout evidence.
  return {
    score: averageConfidence * 0.45 + supportCount * 32 + headerCount * 18,
    confidence: Math.min(
      100,
      Math.round(
        averageConfidence * 0.45 +
        Math.min(45, supportCount * 18) +
        Math.min(25, headerCount * 12),
      ),
    ),
  };
}

function hasCandidateDisagreement<T extends string | number>(entries: ReceiptCandidate<T>[]) {
  const values = new Set(
    entries
      .map(({ candidate }) => candidate.value)
      .filter((value): value is T => value !== null)
      .map(normalizeReceiptFieldValue),
  );
  return values.size > 1;
}

export function extractShopNameCandidate(lines: OCRLine[]): FieldCandidate<string> {
  const uniqueLineHeights = new Map<string, number>();
  for (const line of lines) {
    if (line.height && line.height > 0) {
      const compactText = cleanShopName(line.text).replace(/\s+/g, "");
      uniqueLineHeights.set(
        compactText,
        Math.max(uniqueLineHeights.get(compactText) ?? 0, line.height),
      );
    }
  }
  const baselineHeight = median([...uniqueLineHeights.values()]);
  const productRowsByLine = new Map(
    extractReceiptProductRows(lines.map(({ text }) => text))
      .map((row) => [row.lineIndex, row]),
  );

  const candidates = lines.flatMap((line, index) => {
    const text = cleanShopName(line.text);
    const compactText = text.replace(/\s+/g, "");
    const top = line.top ?? index / Math.max(lines.length, 1);
    const estimatedTop = line.estimatedTop ?? (line.top === undefined);
    const inHeader = top <= shopHeaderHeightRatio || (estimatedTop && index < 2);
    if (!text || !inHeader || datePattern.test(text) || totalKeywords.test(text)) {
      return [];
    }
    if (nonShopNameLine.test(compactText) || shopGreetingLine.test(compactText) ||
        isGenericProductLabel(compactText)) {
      return [];
    }
    if (/(?:TEL|〒|領収書|領収証|レシート|商品名|品名|品目|明細|小計|税額|お預り|おつり|営業時間|ありがとうございました|お買い上げ|登録番号|適格請求書|担当|レジ|ポイント|クーポン|\d{2,4}[-ー]\d{2,4}|[都道府県市区町丁目番地])/i.test(compactText)) {
      return [];
    }
    if ((text.match(/[A-Za-zぁ-ゖァ-ヶ一-龯々〆ヵヶ]/g) ?? []).length < 2) {
      return [];
    }
    const hasShopCharacter = compactText.includes("店");
    const hasBranchSuffix = /(?:店|商店|ストア|マーケット|薬局|銀行)$/.test(compactText);
    const hasDistinctiveSize =
      line.height !== undefined &&
      line.height >= Math.max(baselineHeight * 1.3, 18);
    const productRow = productRowsByLine.get(index);
    if (
      productRow && !isReadableBranchLine(compactText) &&
      (productRow.hasPriceEvidence || !hasNumberedBrandEvidence(productRow.printedName))
    ) {
      return [];
    }
    // Store names printed in the same size as item names are often returned
    // with a lower confidence. Do not discard them just because they have no
    // large font or the character "店". Position is handled in the score.
    if (line.confidence < 30) {
      return [];
    }

    const headerPositionScore = Math.max(
      0,
      34 * (1 - top / shopHeaderHeightRatio),
    );
    const hasReadableBranchLine = lines.some((otherLine) => {
      const otherText = cleanShopName(otherLine.text).replace(/\s+/g, "");
      return otherText !== compactText && isReadableBranchLine(otherText);
    });
    const looksLikeUnrelatedLogoText = /^[A-Za-z][A-Za-z0-9]{1,9}$/.test(compactText);
    const score =
      line.confidence +
      headerPositionScore +
      Number(hasShopCharacter) * 8 +
      Number(hasBranchSuffix) * 18 +
      Number(hasDistinctiveSize) * 5 -
      Number(looksLikeUnrelatedLogoText && hasReadableBranchLine) * 35;
    return [{
      ...line,
      text,
      top,
      score,
      index,
      estimatedTop: line.estimatedTop ?? (line.left === undefined || line.right === undefined),
    }];
  });

  if (candidates.length === 0) {
    return { value: null, confidence: 0 };
  }

  const branchCandidate = [...candidates]
    .filter((candidate) => isReadableBranchLine(candidate.text.replace(/\s+/g, "")))
    .sort((candidateA, candidateB) => candidateA.top - candidateB.top)[0];
  const nameCandidates = branchCandidate
    ? candidates.filter((candidate) =>
      candidate === branchCandidate || canPairShopLines(candidate, branchCandidate),
    )
    : candidates;
  const brandCandidates = nameCandidates
    .filter((candidate) =>
      candidate !== branchCandidate &&
      (isLatinBrandLine(candidate.text) || isJapaneseBrandLine(candidate.text)),
    )
    .sort((candidateA, candidateB) =>
      candidateB.score - candidateA.score || candidateA.top - candidateB.top,
    );
  const brandCandidate = brandCandidates[0];

  const inlineBrand = branchCandidate ? getLatinBrandPart(branchCandidate.text) : "";
  const inlineBranch = inlineBrand ? getBranchPart(branchCandidate.text, inlineBrand) : "";
  if (branchCandidate && inlineBrand && inlineBranch) {
    return {
      value: `${inlineBrand} ${inlineBranch}`.slice(0, 255),
      confidence: branchCandidate.confidence,
      shopNameConfidence: {
        brand: branchCandidate.confidence,
        branch: branchCandidate.confidence,
      },
      shopNameParts: { brand: inlineBrand, branch: inlineBranch },
      shopNameHasBrand: true,
    };
  }

  if (branchCandidate) {
    for (const candidate of brandCandidates) {
      const inlineJapaneseBranch = getCorroboratedJapaneseBranch(branchCandidate.text, candidate.text);
      if (inlineJapaneseBranch) {
        return {
          value: branchCandidate.text.slice(0, 255),
          confidence: branchCandidate.confidence,
          shopNameConfidence: { brand: candidate.confidence, branch: branchCandidate.confidence },
          shopNameParts: { brand: candidate.text, branch: inlineJapaneseBranch },
          shopNameHasBrand: true,
        };
      }
    }
  }

  if (
    brandCandidate &&
    branchCandidate &&
    brandCandidate !== branchCandidate &&
    nameCandidates.includes(brandCandidate)
  ) {
    return {
      value: `${brandCandidate.text} ${branchCandidate.text}`.slice(0, 255),
      confidence: Math.min(
        100,
        Math.round((brandCandidate.confidence + branchCandidate.confidence) / 2 + 8),
      ),
      shopNameConfidence: {
        brand: brandCandidate.confidence,
        branch: branchCandidate.confidence,
      },
      shopNameParts: { brand: brandCandidate.text, branch: branchCandidate.text },
      shopNameHasBrand: true,
    };
  }

  // If the receipt uses one font size throughout, the first plausible line in
  // the header is a stronger signal than a later product line with a higher
  // OCR confidence. Give the first visual candidate a bounded bonus so that a
  // clearly higher-confidence header candidate can still win.
  const firstVisualCandidate = [...nameCandidates].sort(
    (candidateA, candidateB) => candidateA.top - candidateB.top,
  )[0];
  if (firstVisualCandidate) {
    firstVisualCandidate.score += 30;
  }

  const selected = nameCandidates.sort((candidateA, candidateB) =>
    candidateB.score - candidateA.score || candidateA.top - candidateB.top,
  )[0];
  const selectedIsBranchOnly = selected === branchCandidate &&
    /店$/.test(selected.text.replace(/\s+/g, "")) &&
    !/商店$/.test(selected.text.replace(/\s+/g, ""));
  return {
    value: selected.text.slice(0, 255),
    confidence: selectedIsBranchOnly
      ? Math.min(unverifiedBranchConfidence, selected.confidence)
      : selected.confidence,
    ...(selectedIsBranchOnly ? { unverifiedBranchOcrConfidence: selected.confidence } : {}),
  };
}

function hasNumberedBrandEvidence(name: string) {
  const retailerName = /(?:スーパー|マート|コンビニ|ストア|商店|市場|薬局|マーケット|銀行|\b(?:mart|market|store|shop))$/i;
  // A compact name can carry a number in either script. A longer phrase with
  // a bare amount needs more evidence, such as a retail descriptor.
  return (isLatinBrandLine(name) || isJapaneseBrandLine(name)) &&
    (retailerName.test(name) || /^[\p{L}\p{N}&.'’・-]+$/u.test(name));
}

function isReadableBranchLine(value: string) {
  return /[ぁ-ゖァ-ヶ一-龯々〆ヵヶ]/.test(value) &&
    /(?:店|商店|ストア|マーケット|薬局|銀行)$/.test(value);
}

function isGenericProductLabel(compact: string) {
  const productLabel = compact.replace(/^(?:期間限定|季節限定|数量限定|新商品|特売)+/, "");
  return genericProductName.test(productLabel);
}

function isJapaneseBrandLine(value: string) {
  const compact = value.normalize("NFKC").replace(/\s+/g, "");
  return /[ぁ-ゖァ-ヶ一-龯々〆ヵヶ]/.test(compact) &&
    !isReadableBranchLine(compact) &&
    !isGenericProductLabel(compact) &&
    !nonShopNameLine.test(compact) &&
    !/(?:です|ます|ました|ません|ください|ませ)$/.test(compact);
}

function getCorroboratedJapaneseBranch(value: string, brand: string) {
  // A space can split a place name. Only use a boundary corroborated by a brand line.
  const brandKey = normalizeReceiptFieldValue(brand);
  for (const separator of value.matchAll(/\s+/g)) {
    if (normalizeReceiptFieldValue(value.slice(0, separator.index)) === brandKey) {
      const branch = value.slice(separator.index + separator[0].length);
      return isReadableBranchLine(normalizeReceiptFieldValue(branch)) ? branch : "";
    }
  }
  return "";
}

function isLatinBrandLine(value: string) {
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  const latinCharacters = normalized.match(/[A-Za-z]/g) ?? [];
  return latinCharacters.length >= 5 &&
    latinBrandPrefix.exec(normalized)?.[0] === normalized &&
    !/(?:thank\s+you|receipt|register|total|subtotal)/i.test(normalized);
}

function getShopBrandPart(value: string, shopNameParts?: { brand: string; branch: string }) {
  if (shopNameParts?.brand) {
    return shopNameParts.brand;
  }
  const latinBrand = getLatinBrandPart(value);
  if (latinBrand) {
    return latinBrand;
  }
  return isJapaneseBrandLine(value) ? value.trim() : "";
}

function getShopBranchPart(value: string, shopNameParts?: { brand: string; branch: string }) {
  if (shopNameParts?.branch) {
    return shopNameParts.branch;
  }
  const brand = getLatinBrandPart(value);
  return brand ? getBranchPart(value, brand) : "";
}

function areSimilarShopCandidates(left: ReceiptFieldVote<string>, right: ReceiptFieldVote<string>) {
  const leftBrand = getShopBrandPart(left.value, left.shopNameParts);
  const rightBrand = getShopBrandPart(right.value, right.shopNameParts);
  if (!leftBrand || !rightBrand) {
    return false;
  }

  const leftBranch = getShopBranchPart(left.value, left.shopNameParts);
  const rightBranch = getShopBranchPart(right.value, right.shopNameParts);
  if (
    leftBranch && rightBranch &&
    normalizeReceiptFieldValue(leftBranch) !== normalizeReceiptFieldValue(rightBranch)
  ) {
    return false;
  }

  return levenshteinDistance(
    normalizeReceiptFieldValue(leftBrand),
    normalizeReceiptFieldValue(rightBrand),
  ) <= 1;
}

function getLatinBrandPart(value: string) {
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  const prefix = latinBrandPrefix.exec(normalized)?.[0] ?? "";
  const suffix = normalized.slice(prefix.length);
  // Keep numbers within the brand and move a trailing number into a branch such as "5条店".
  const numberStartsBranch = isReadableBranchLine(suffix) &&
    (!prefix.endsWith(" ") || /^(?:条|丁目|号|番|階)/.test(suffix));
  const brand = numberStartsBranch ? prefix.trimEnd().replace(/ +\d+(?:-\d+)*$/, "") : prefix.trimEnd();
  return /[A-Za-z]/.test(brand) && brand.length >= 5 ? brand : "";
}

function getBranchPart(value: string, brand = getLatinBrandPart(value)) {
  const branch = value.slice(brand.length).trim();
  return isReadableBranchLine(branch) ? branch : "";
}

function selectShopRepresentation(votes: ReceiptFieldVote<string>[]): FieldCandidate<string> {
  const spellings = new Map<string, ReceiptFieldVote<string>[]>();
  for (const vote of votes) {
    const key = normalizeReceiptFieldValue(
      getShopBrandPart(vote.value, vote.shopNameParts) || vote.value,
    );
    const spellingVotes = spellings.get(key) ?? [];
    spellingVotes.push({ ...vote, confidence: vote.shopNameConfidence?.brand ?? vote.confidence });
    spellings.set(key, spellingVotes);
  }

  const selected = [...spellings.values()].map((spellingVotes) => ({
    votes: spellingVotes,
    ...scoreReceiptFieldVotes(spellingVotes),
  })).sort((left, right) => right.score - left.score)[0];
  const bestSpelling = selected.votes.sort((left, right) =>
    right.confidence - left.confidence || Number(right.fromHeader) - Number(left.fromHeader),
  )[0];
  const brand = getShopBrandPart(bestSpelling.value, bestSpelling.shopNameParts);

  // Only use a branch that belongs to the selected brand spelling group.
  // Combining the highest-confidence branch from an unrelated store can
  // manufacture a store name that no OCR pass actually saw.
  const branch = votes.filter((vote) =>
    getShopBranchPart(vote.value, vote.shopNameParts) &&
    getShopBrandPart(vote.value, vote.shopNameParts).length > 0 &&
    areSimilarShopCandidates(vote, bestSpelling),
  )
    .sort((left, right) =>
      (right.shopNameConfidence?.branch ?? right.confidence) -
      (left.shopNameConfidence?.branch ?? left.confidence),
    )[0];
  const branchValue = branch
    ? getShopBranchPart(branch.value, branch.shopNameParts)
    : "";
  const value = brand && branchValue
    ? `${brand} ${branchValue}`.slice(0, 255)
    : bestSpelling.value;
  const branchConfidence = branch?.shopNameConfidence?.branch ?? branch?.confidence ??
    bestSpelling.shopNameConfidence?.branch;
  const confidence = branchConfidence !== undefined
    ? Math.round((selected.confidence + branchConfidence) / 2)
    : selected.confidence;
  const compactBestSpelling = bestSpelling.value.normalize("NFKC").replace(/\s+/g, "");
  const branchOnly = !brand &&
    !bestSpelling.shopNameConfidence &&
    isReadableBranchLine(compactBestSpelling) &&
    !bestSpelling.shopNameHasBrand;
  return {
    value,
    confidence: branchOnly ? Math.min(unverifiedBranchConfidence, confidence) : confidence,
    ...(brand && branchValue
      ? {
        shopNameConfidence: {
          brand: bestSpelling.shopNameConfidence?.brand ?? bestSpelling.confidence,
          branch: branchConfidence ?? bestSpelling.confidence,
        },
        shopNameParts: { brand, branch: branchValue },
        shopNameHasBrand: true as const,
      }
      : {}),
  };
}

function levenshteinDistance(left: string, right: string) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1];
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      const substitutionCost = left[leftIndex] === right[rightIndex] ? 0 : 1;
      current.push(Math.min(
        current[rightIndex] + 1,
        previous[rightIndex + 1] + 1,
        previous[rightIndex] + substitutionCost,
      ));
    }
    for (let index = 0; index < current.length; index += 1) {
      previous[index] = current[index];
    }
  }
  return previous[right.length];
}

export function choosePreferredShopNameCandidate(
  rawCandidates: FieldCandidate<string>[],
  fallbackCandidate?: FieldCandidate<string>,
): FieldCandidate<string> {
  const preferredRawCandidate = resolveFieldCandidate(rawCandidates);
  if (preferredRawCandidate.value === null) {
    return fallbackCandidate ?? { value: null, confidence: 0 };
  }
  if (!fallbackCandidate || fallbackCandidate.value === null) {
    return preferredRawCandidate;
  }

  const normalizedRaw = preferredRawCandidate.value.normalize("NFKC").replace(/\s+/g, "");
  const normalizedFallback = fallbackCandidate.value.normalize("NFKC").replace(/\s+/g, "");
  if (normalizedRaw === normalizedFallback) {
    return preferredRawCandidate;
  }

  // A header-only pass is especially valuable for inverse-color logos. Compare
  // layout support and confidence together instead of using confidence alone.
  const rawScore = preferredRawCandidate.confidence * 0.45 + 32;
  const headerScore = fallbackCandidate.confidence * 0.45 + 32 + 18;
  return headerScore > rawScore ? fallbackCandidate : preferredRawCandidate;
}

export function resolveFieldCandidate<T extends string | number>(
  candidates: FieldCandidate<T>[],
): FieldCandidate<T> {
  const groups = new Map<string, { value: T; confidences: number[] }>();
  for (const candidate of candidates) {
    if (candidate.value === null) {
      continue;
    }
    const key = typeof candidate.value === "string"
      ? candidate.value.normalize("NFKC").replace(/\s+/g, "").toLocaleLowerCase()
      : String(candidate.value);
    const group = groups.get(key) ?? { value: candidate.value, confidences: [] };
    group.confidences.push(candidate.confidence ?? 0);
    groups.set(key, group);
  }

  const ranked = [...groups.values()].map(({ value, confidences }) => {
    const average = confidences.reduce((sum, current) => sum + current, 0) / confidences.length;
    return {
      value,
      confidence: Math.min(100, Math.round(average + 8 * (confidences.length - 1))),
      // Repeated agreement across independent OCR passes is stronger evidence
      // than a single high-confidence result.
      score: average + 32 * (confidences.length - 1),
    };
  }).sort((candidateA, candidateB) => candidateB.score - candidateA.score);

  const selected = ranked[0];
  return selected
    ? { value: selected.value, confidence: selected.confidence }
    : { value: null, confidence: 0 };
}

function median(values: number[]) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((valueA, valueB) => valueA - valueB);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

export function extractPurchasedAt(rawText: string) {
  const match = datePattern.exec(rawText);
  if (!match?.groups) {
    return null;
  }

  const parsedYear = Number(match.groups.year);
  const year = parsedYear < 100 ? 2000 + parsedYear : parsedYear;
  const month = Number(match.groups.month);
  const day = Number(match.groups.day);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }

  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function extractDateCandidate(
  rawText: string,
  lines: OCRLine[],
  fallbackConfidence: number,
): FieldCandidate<string> {
  const lineCandidates = lines.flatMap((line) => {
    const value = extractPurchasedAt(line.text);
    if (!value) {
      return [];
    }
    const top = line.top ?? 1;
    return [{
      value,
      confidence: line.confidence,
      score: line.confidence + (top < 0.55 ? 8 : 0) - top * 12,
    }];
  }).sort((candidateA, candidateB) => candidateB.score - candidateA.score);

  const selected = lineCandidates[0];
  if (selected) {
    return { value: selected.value, confidence: selected.confidence };
  }
  const value = extractPurchasedAt(rawText);
  return {
    value,
    confidence: value ? fallbackConfidence : 0,
  };
}

export function extractTotalCandidate(
  rawText: string,
  lines: OCRLine[],
  fallbackConfidence: number,
  onEvidence?: (reason: TotalExtraction, rejectedAmounts?: number[]) => void,
): FieldCandidate<number> {
  const normalizedLines = rawText.split(/\r?\n/).map((line) => line.normalize("NFKC"));
  const labeledTotal = selectLabeledTotal(normalizedLines);
  if (labeledTotal) {
    onEvidence?.(labeledTotal.evidence);
    const confidences = extractLabeledTotals(lines.map((line) => line.text.normalize("NFKC")))
      .filter((total) => total.value === labeledTotal.value)
      .map(({ labelIndex, amountIndex }) =>
        Math.min(lines[labelIndex].confidence, lines[amountIndex].confidence),
      );
    return {
      value: labeledTotal.value,
      confidence: confidences.length > 0 ? Math.max(...confidences) : fallbackConfidence,
      evidence: isWeakAdjacentTotal(labeledTotal, normalizedLines) ? "inferredTotal" : "labeledTotal",
    };
  }

  const value = extractInferredTotalAmount(normalizedLines, onEvidence);
  if (value === null) {
    return { value: null, confidence: 0 };
  }

  const amountConfidence = lines
    .filter((line) => extractCurrencyAmounts(line.text.normalize("NFKC")).includes(value))
    .reduce((best, line) => Math.max(best, line.confidence), 0);
  return {
    value,
    confidence: amountConfidence > 0
      ? Math.round(amountConfidence * 0.75)
      : Math.round(fallbackConfidence * 0.65),
    evidence: "inferredTotal",
  };
}

export function extractTotalAmount(rawText: string) {
  const lines = rawText.split(/\r?\n/).map((line) => line.normalize("NFKC"));
  return selectLabeledTotal(lines)?.value ?? extractInferredTotalAmount(lines);
}

function isWeakAdjacentTotal(total: { evidence: TotalEvidence; amountIndex: number }, lines: string[]) {
  return total.evidence === "adjacentLineLabel" && !/[¥\\]|^Y\d|円/.test(lines[total.amountIndex].trim());
}

function selectLabeledTotal(lines: string[]) {
  const totals = extractLabeledTotals(lines);
  return totals.filter((total) => !isWeakAdjacentTotal(total, lines)).at(-1) ?? totals.at(-1);
}

const cashLabel = /(?:現\s*金|(?:お\s*)?預\s*(?:か\s*)?り)/;
const changeLabel = /(?:お\s*(?:釣\s*り?|つ\s*り|的\s*り)|釣\s*(?:り|銭))/;

function extractLabeledTotals(lines: string[]) {
  const totals: Array<{ value: number; labelIndex: number; amountIndex: number; evidence: TotalEvidence }> = [];

  for (const [index, line] of lines.entries()) {
    const keywordMatch = totalKeywords.exec(line);
    if (
      !keywordMatch ||
      hasNonMonetaryAggregatePrefix(line, keywordMatch.index) ||
      hasNonMonetaryAggregateSuffix(line, keywordMatch.index, keywordMatch[0].length)
    ) {
      continue;
    }

    const afterKeyword = line.slice(keywordMatch.index + keywordMatch[0].length)
      .replace(/^\s*(?:\(\s*(?:(?:消\s*費\s*)?税\s*込(?:み)?|内\s*税)\s*\)|(?:消\s*費\s*)?税\s*込(?:み)?)/, "")
      .split(/(?:お\s*預|預\s*り|お\s*釣|お\s*つ\s*り|現\s*金|小\s*計|(?:内\s*|外\s*)?消\s*費\s*税|税\s*額|内\s*税)/)[0];
    const sameLineAmount = extractPrioritizedTotalAmount(afterKeyword);
    const nextIndex = nextNonblankTotalLine(lines, index);
    const nextLine = lines[nextIndex]?.trim() ?? "";
    const looksLikeItemCount = /^\d{1,2}$/.test(nextLine) &&
      !!parseReceiptProductPrice(lines[nextNonblankTotalLine(lines, nextIndex)] ?? "")?.name;
    const nextLineAmount = bareAmountLine.test(nextLine) && !looksLikeItemCount
      ? extractPrioritizedTotalAmount(nextLine)
      : null;
    const head = (sameLineAmount !== null ? afterKeyword : nextLine).trim();
    const headMatch = /^[¥\\Y]\s*([1-9]\d{0,2})$/.exec(head);
    const tailIndex = sameLineAmount !== null ? nextIndex : nextNonblankTotalLine(lines, nextIndex);
    const tail = lines[tailIndex]?.trim() ?? "";
    const corroborated = totalFromAdjacentSubtotalAndTax(lines, index);
    const joined = headMatch && /^\d{3}$/.test(tail) ? Number(headMatch[1] + tail) : null;
    if (joined !== null && (joined === corroborated ||
      matchesCashAndChange(lines, tailIndex, joined) || confirmsSplitTotalWithTax(lines, index, joined))) {
      totals.push({
        value: joined,
        labelIndex: index, amountIndex: tailIndex, evidence: "splitLineLabel",
      });
      continue;
    }

    const value = sameLineAmount ?? nextLineAmount;
    // A truncated prefix of a verified total is common when an OCR column splits.
    if (corroborated !== null && (value === null ||
      (value !== corroborated && String(corroborated).startsWith(String(value))))) {
      totals.push({ value: corroborated, labelIndex: index, amountIndex: index, evidence: "subtotalPlusTax" });
    } else if (value !== null) {
      const sameLine = sameLineAmount !== null;
      totals.push({
        value, labelIndex: index, amountIndex: sameLine ? index : nextIndex,
        evidence: sameLine ? "sameLineLabel" : "adjacentLineLabel",
      });
    }
  }

  return totals;
}

function nextNonblankTotalLine(lines: string[], index: number) {
  let next = index + 1;
  while (next < index + 3 && lines[next]?.trim() === "") next += 1;
  return next;
}

function confirmsSplitTotalWithTax(lines: string[], labelIndex: number, total: number) {
  const [subtotalLabel, subtotalText, taxLabel, taxText] = lines
    .slice(Math.max(0, labelIndex - 9), labelIndex)
    .map((line) => line.trim()).filter(Boolean).slice(-4);
  if (!taxText || !/^(?:外\s*)?消\s*費\s*税$/.test(taxLabel) || /税\s*込/.test(subtotalLabel)) {
    return false;
  }
  const subtotal = readBreakdownAmount(subtotalText);
  // OCR may leave one stray character before the currency marker.
  const tax = readBreakdownAmount(taxText.replace(/^[^\d¥\\Y]\s*(?=[¥\\Y])/, ""));
  return subtotal !== null && tax !== null && subtotal + tax === total &&
    [8, 10].some((rate) => Math.abs(subtotal * rate / 100 - tax) < 1);
}

function matchesCashAndChange(lines: string[], totalIndex: number, total: number) {
  const payment = lines.slice(totalIndex + 1, totalIndex + 16).filter((line) => line.trim());
  const changeIndex = payment.findIndex((line) => changeLabel.test(line));
  if (changeIndex < 1) return false;
  const changeText = payment[changeIndex].split(changeLabel)[1].trim() || payment[changeIndex + 1]?.trim() || "";
  const change = /^[¥\\Y]?\s*0(?:\s*円)?$/.test(changeText) ? 0 : readBreakdownAmount(changeText);
  if (change === null) return false;

  const cashIndex = payment.findIndex((line) => cashLabel.test(line));
  if (cashIndex >= changeIndex) return false;
  const cashText = cashIndex < 0
    ? payment[changeIndex - 1].trim()
    : payment[cashIndex].split(cashLabel)[1].trim() ||
      (cashIndex + 1 < changeIndex ? payment[cashIndex + 1].trim() : "");
  // A currency-only amount directly above the change can supply a missing cash label.
  if (cashIndex < 0 && !/^[¥\\Y]|円$/.test(cashText)) return false;
  return readBreakdownAmount(cashText) === total + change;
}

function totalFromAdjacentSubtotalAndTax(lines: string[], labelIndex: number) {
  // Require a contiguous summary at the end of the item list, with no
  // intervening discount, payment or included-tax breakdown.
  const summary = lines.slice(Math.max(0, labelIndex - 7), labelIndex).join("\n");
  const amount = "(?:[¥\\\\]\\s*)?(\\d{1,3}(?:,\\s*\\d{3})+|\\d+)(?:\\s*円)?";
  const pattern = new RegExp(
    "^\\s*(税\\s*抜(?:き)?\\s*)?小\\s*計(?:[ \\t]+\\d+\\s*(?:点|個|品|数))?\\s*(?:\\d+\\s*(?:点|個|品|数)\\s*)?" +
    amount + "\\s*(外\\s*)?消\\s*費\\s*税\\s*" + amount + "\\s*(?![\\s\\S])",
    "m",
  );
  const match = pattern.exec(summary);
  if (!match) return null;
  const [, netLabel, subtotalText, externalLabel, taxText] = match;
  const subtotal = Number(subtotalText.replace(/[,\s]/g, ""));
  const tax = Number(taxText.replace(/[,\s]/g, ""));
  const total = subtotal + tax;
  if (tax <= 0 || tax > subtotal * 0.1 || !Number.isSafeInteger(total)) return null;
  return netLabel || externalLabel || matchesCashAndChange(lines, labelIndex, total) ? total : null;
}

const taxBaseLabel = /^\s*\(?\s*(\d{1,2})\s*%\s*(?:対\s*象|対|TH|T\s*H)/i;
const includedTaxLabel = /(?:内\s*消\s*費\s*税|内\s*税)/;
const externalTaxLabel = /(?:外\s*(?:税|\d+\s*%)|税\s*抜)/;

function readBreakdownAmount(line: string) {
  const value = line.trim().replace(/\)$/, "").trim();
  return bareAmountLine.test(value) ? extractPrioritizedTotalAmount(value) : null;
}

function totalConfirmedByTaxBreakdown(lines: string[]) {
  const totals = new Set<number>();
  for (const [index, line] of lines.entries()) {
    // Some OCR layouts split both parenthesized breakdown labels from their
    // amounts. Require a matching rate, tax label and printed gross above.
    const base = /^\s*\(\s*(8|10)\s*%[^\d]*.*$/.exec(line);
    if (!base || /税|税込/.test(line) || extractCurrencyAmounts(line).length) continue;
    const taxLabel = lines[index + 2]?.match(/^\s*\(\s*(8|10)\s*%.*税/);
    if (!taxLabel || taxLabel[1] !== base[1] || extractCurrencyAmounts(lines[index + 2]).length) continue;
    const baseLine = lines[index + 1] ?? "";
    const taxLine = lines[index + 3] ?? "";
    if (!/\)\s*$/.test(baseLine) || !/\)\s*$/.test(taxLine)) continue;
    const subtotal = readBreakdownAmount(baseLine);
    const tax = readBreakdownAmount(taxLine);
    if (subtotal === null || tax === null || Math.abs(subtotal * Number(base[1]) / 100 - tax) >= 1) continue;
    const gross = subtotal + tax;
    if (Number.isSafeInteger(gross) && readBreakdownAmount(lines[index - 1] ?? "") === gross) totals.add(gross);
  }
  return totals.size === 1 ? [...totals][0] : null;
}

function extractInferredTotalAmount(lines: string[], onEvidence?: (reason: TotalExtraction, rejectedAmounts?: number[]) => void) {
  const rows = lines.filter((line) => line.trim());
  const taxBases = rows.flatMap((line, index) => {
    const match = taxBaseLabel.exec(line);
    if (!match) return [];
    return [{
      rate: Number(match[1]),
      amount: extractPrioritizedTotalAmount(line.slice(match[0].length)) ??
        readBreakdownAmount(rows[index + 1] ?? ""),
      index,
    }];
  });
  const hasMultipleRates = new Set(taxBases.map(({ rate }) => rate)).size > 1;
  const taxAmounts = [...new Set(taxBases.flatMap(({ amount }) => amount === null ? [] : [amount]))];
  const breakdownTotal = !hasMultipleRates ? totalConfirmedByTaxBreakdown(rows) : null;
  if (breakdownTotal !== null) {
    onEvidence?.("subtotalPlusTax");
    return breakdownTotal;
  }
  const repeated = extractRepeatedCurrencyAmount(rows, new Set(taxAmounts));
  if (repeated !== null) {
    onEvidence?.("repeatedAmount");
    return repeated;
  }

  if (!hasMultipleRates && taxAmounts.length === 1 && !lines.some((line) => externalTaxLabel.test(line))) {
    const [amount] = taxAmounts;
    const hasIncludedTax = taxBases.some(({ index }) =>
      rows.slice(index, index + 4).some((line) => includedTaxLabel.test(line)));
    const products = extractReceiptProductRows(rows.slice(0, taxBases[0].index))
      .filter((row) => row.hasPriceEvidence && !/^[A-Za-z\d\s]+$/.test(row.name));
    const itemSumMatches = products.length >= 2 &&
      !lines.some((line) => /値\s*引|割\s*引|クーポン/.test(line)) &&
      products.reduce((sum, row) => sum + row.amount, 0) === amount;
    const markedReducedRatePrices = rows.slice(Math.max(0, taxBases[0].index - 8), taxBases[0].index)
      .filter((line) => /軽\s*$/.test(line))
      .flatMap((line) => extractCurrencyAmounts(line));
    const expectedIncludedTax = amount * 8 / 108;
    const corroboratedReducedRate = taxBases[0].rate === 8 &&
      markedReducedRatePrices.length >= 2 &&
      !lines.some((line) => /値\s*引|割\s*引|クーポン/.test(line)) &&
      markedReducedRatePrices.reduce((sum, price) => sum + price, 0) === amount &&
      rows.slice(taxBases[0].index + 1, taxBases[0].index + 4).some((line) => {
        const tax = readBreakdownAmount(line);
        return tax !== null && Math.abs(tax - expectedIncludedTax) < 1;
      });
    if (corroboratedReducedRate ||
      (hasIncludedTax && (itemSumMatches || extractReceiptProductRows(lines).length === 0))) {
      onEvidence?.("taxBase");
      return amount;
    }
  }

  onEvidence?.(hasMultipleRates ? "multipleTaxRates" :
    taxBases.length > 0 ? "taxBaseInsufficientEvidence" : "noEligibleAmount", taxAmounts);
  return null;
}

export function toClientOCRResult(result: ReceiptOCRResult): ClientOCRResult {
  const { field_confidence: _fieldConfidence, ...clientResult } = result;
  return clientResult;
}

function hasNonMonetaryAggregatePrefix(value: string, keywordIndex: number) {
  const prefix = value.slice(0, keywordIndex);
  const precedingSubtotal = /小\s*計\s*(.*)$/.exec(prefix);
  if (precedingSubtotal && bareAmountLine.test(precedingSubtotal[1].trim())) {
    // A complete subtotal and amount can precede a separate total on the same line.
    return false;
  }
  return /(?:商品|値引|割引|小\s*計|前\s*合\s*計|ポイント|マイル|残\s*高|獲\s*得|加\s*算|利用|使用|還\s*元)/i.test(prefix);
}

function hasNonMonetaryAggregateSuffix(value: string, keywordIndex: number, keywordLength: number) {
  const suffix = value.slice(keywordIndex + keywordLength).normalize("NFKC");
  const nonMonetaryMatch = suffix.match(/(?:ポイント|マイル|残\s*高|獲\s*得|加\s*算|利用|使用|還\s*元)/i);
  if (!nonMonetaryMatch || nonMonetaryMatch.index === undefined) {
    return false;
  }

  const prefixBeforeLabel = suffix.slice(0, nonMonetaryMatch.index);
  if (/[（(\[【]/.test(prefixBeforeLabel)) {
    return false;
  }

  const amountMatches = [
    ...suffix.matchAll(currencyAmountPattern),
    ...suffix.matchAll(plainAmountPattern),
  ].map((match) => ({
    match,
    index: match.index ?? 0,
    value: Number(match[1].replace(/[\s,.]/g, "")),
  }));
  const uniqueAmountMatches: typeof amountMatches = [];
  for (const item of amountMatches) {
    const duplicate = uniqueAmountMatches.some((candidate) =>
      candidate.value === item.value && Math.abs(candidate.index - item.index) <= 2,
    );
    if (!duplicate) {
      uniqueAmountMatches.push(item);
    }
  }
  const firstAmount = uniqueAmountMatches.sort((matchA, matchB) => matchA.index - matchB.index)[0];
  if (!firstAmount || nonMonetaryMatch.index > firstAmount.index) {
    return false;
  }

  return !uniqueAmountMatches.some((match) => match.index > firstAmount.index);
}

function cleanShopName(value: string) {
  const normalized = value.normalize("NFKC")
    .replace(/0\d{1,4}[-ー−]\s*\d{1,4}[-ー−]\s*\d{3,4}/g, " ")
    .trim();
  const withoutLeadingNoise = normalized.replace(
    /^[^A-Za-zぁ-ゖァ-ヶ一-龯々〆ヵヶ0-9]+/,
    "",
  );
  return withoutLeadingNoise
    .replace(/((?:店|商店|ストア|マーケット|薬局|銀行))\s+[A-Za-z0-9®©™]{1,3}\s*$/u, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function extractCurrencyAmounts(line: string) {
  return [...line.matchAll(currencyAmountPattern)]
    .map((match) => Number(match[1].replace(/[\s,.]/g, "")))
    .filter((amount) => Number.isSafeInteger(amount) && amount > 0);
}

function extractPrioritizedTotalAmount(value: string) {
  const sanitized = value
    .replace(
      /(?:^|[\s:：=＝\-ー—~～()（）\[\]【】])(?:ポイント|マイル|残\s*高|獲\s*得|加\s*算|利用|使用|還\s*元)\s*(?=\d)/gi,
      " ",
    )
    .replace(
      /[（(\[]\s*(?:ポイント|マイル|残\s*高|獲\s*得|加\s*算|利用|使用|還\s*元)[^）\])\]]*[）\])\]]/gi,
      " ",
    )
    .replace(
      /20\d{2}\s*(?:[\/\.\-]|年)\s*\d{1,2}\s*(?:[\/\.\-]|月)\s*\d{1,2}(?:\s*日)?/g,
      " ",
    )
    .replace(/\d{1,2}\s*:\s*\d{2}(?::\s*\d{2})?/g, " ")
    .replace(/\d+(?:\.\d+)?\s*[%％]/g, " ")
    .replace(/\d+\s*(?:点|個|品|件)/g, " ");

  const candidates = [
    ...extractAmountCandidates(sanitized, currencyAmountPattern, true),
    ...extractAmountCandidates(sanitized, plainAmountPattern, false),
  ].sort(
    (candidateA, candidateB) =>
      candidateA.start - candidateB.start ||
      Number(candidateB.hasCurrency) - Number(candidateA.hasCurrency),
  );

  const directlyAfterKeyword = candidates.find((candidate) =>
    /^[\s:：=＝\-ー—~～()（）[\]【】]*$/.test(
      sanitized.slice(0, candidate.start),
    ),
  );
  return (
    (directlyAfterKeyword && (directlyAfterKeyword.hasCurrency ||
      !candidates.some((candidate) => candidate.hasCurrency)) ? directlyAfterKeyword.amount : undefined) ??
    candidates.find((candidate) => candidate.hasCurrency)?.amount ??
    candidates[0]?.amount ??
    null
  );
}

function extractAmountCandidates(
  value: string,
  pattern: RegExp,
  hasCurrency: boolean,
) {
  return [...value.matchAll(pattern)].flatMap((match) => {
    const amount = Number(match[1].replace(/[\s,.]/g, ""));
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      hasInvalidAmountSuffix(value.slice(end))
    ) {
      return [];
    }
    return [{ amount, start, hasCurrency }];
  });
}

function hasInvalidAmountSuffix(value: string) {
  const suffix = value.trimStart();
  if (/^(?:点|個|品|件)/.test(suffix)) {
    return true;
  }
  return (
    /^[A-Za-zァ-ヶ一-龯々〆ヵヶ]/.test(suffix) &&
    !/^(?:円|税込|税)/.test(suffix)
  );
}

function extractRepeatedCurrencyAmount(lines: string[], breakdownAmounts: Set<number>) {
  const counts = new Map<number, number>();
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    const previous = lines[index - 1] ?? "";
    if (cashLabel.test(line) || changeLabel.test(line) ||
      ((cashLabel.test(previous) || changeLabel.test(previous)) &&
        !extractCurrencyAmounts(previous).length && !/\d/.test(previous))) {
      continue;
    }
    if (nonTotalAmountLine.test(line) || taxBaseLabel.test(line) || /^\s*外\s*$/.test(previous) ||
      totalKeywords.test(line) || /^\(|\)$/.test(trimmed) ||
      /^[\s(]*(?:小\s*計|(?:内\s*)?消\s*費\s*税)\s*$/.test(previous)) {
      for (const amount of extractCurrencyAmounts(line)) breakdownAmounts.add(amount);
      if (bareAmountLine.test(trimmed)) {
        const amount = extractPrioritizedTotalAmount(trimmed);
        if (amount !== null) breakdownAmounts.add(amount);
      }
      continue;
    }
    if (parseReceiptProductPrice(line)?.name) continue;
    for (const amount of new Set(extractCurrencyAmounts(line))) {
      counts.set(amount, (counts.get(amount) ?? 0) + 1);
    }
  }
  const eligible = [...counts].filter(([amount, count]) => count >= 2 && !breakdownAmounts.has(amount));
  // Multiple unexplained repeated amounts are ambiguous.
  return eligible.length === 1 ? eligible[0][0] : null;
}

export function calculateReceiptImageSize(width: number, height: number) {
  return calculateReceiptImageSizeWithLimits(
    width,
    height,
    maxReceiptImageSide,
    maxReceiptImagePixels,
  );
}

type ReceiptImageRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type ReceiptImageSizeLimits = {
  maxSide: number;
  maxPixels: number;
};

function calculateReceiptImageSizeWithLimits(
  width: number,
  height: number,
  maxSide: number,
  maxPixels: number,
) {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error("画像の大きさを取得できませんでした。");
  }

  const maxSideScale = maxSide / Math.max(width, height);
  const pixelScale = Math.sqrt(maxPixels / (width * height));
  const scale = Math.min(1, maxSideScale, pixelScale);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

async function prepareReceiptImage(image: File, crop?: ReceiptImageCrop) {
  return prepareReceiptRegion(
    image,
    crop,
    { x: 0, y: 0, width: 1, height: 1 },
    { maxSide: maxReceiptImageSide, maxPixels: maxReceiptImagePixels },
  );
}

async function prepareReceiptRegion(
  image: File,
  crop: ReceiptImageCrop | undefined,
  region: ReceiptImageRegion,
  limits: ReceiptImageSizeLimits,
) {
  const bitmap = await createImageBitmap(image, {
    imageOrientation: "from-image",
  });
  const cropX = Math.max(0, Math.min(1, crop?.x ?? 0));
  const cropY = Math.max(0, Math.min(1, crop?.y ?? 0));
  const cropWidth = Math.max(0, Math.min(1, crop?.width ?? 1));
  const cropHeight = Math.max(0, Math.min(1, crop?.height ?? 1));
  const regionX = Math.max(0, Math.min(1, region.x));
  const regionY = Math.max(0, Math.min(1, region.y));
  const regionRight = Math.max(regionX, Math.min(1, region.x + region.width));
  const regionBottom = Math.max(regionY, Math.min(1, region.y + region.height));
  const sourceLeftRatio = Math.min(1, cropX + cropWidth * regionX);
  const sourceTopRatio = Math.min(1, cropY + cropHeight * regionY);
  const sourceRightRatio = Math.min(1, cropX + cropWidth * regionRight);
  const sourceBottomRatio = Math.min(1, cropY + cropHeight * regionBottom);
  const sourceX = Math.floor(bitmap.width * sourceLeftRatio);
  const sourceY = Math.floor(bitmap.height * sourceTopRatio);
  const sourceWidth = Math.max(1, Math.floor(bitmap.width * sourceRightRatio) - sourceX);
  const sourceHeight = Math.max(1, Math.floor(bitmap.height * sourceBottomRatio) - sourceY);
  const size = calculateReceiptImageSizeWithLimits(
    sourceWidth,
    sourceHeight,
    limits.maxSide,
    limits.maxPixels,
  );
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;

  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close();
    throw new Error("画像の前処理を開始できませんでした。");
  }

  try {
    context.drawImage(
      bitmap,
      sourceX,
      sourceY,
      sourceWidth,
      sourceHeight,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  } finally {
    bitmap.close();
  }

  return canvas;
}

function copyCanvas(source: HTMLCanvasElement) {
  const copy = document.createElement("canvas");
  copy.width = source.width;
  copy.height = source.height;
  const context = copy.getContext("2d");
  if (!context) {
    throw new Error("画像の前処理を開始できませんでした。");
  }
  context.drawImage(source, 0, 0);
  return copy;
}

function enhanceReceiptImage(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    throw new Error("画像の前処理を開始できませんでした。");
  }

  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const pixels = imageData.data;
  const grayscale = new Uint8Array(pixels.length / 4);
  const histogram = new Uint32Array(256);
  for (let pixelIndex = 0; pixelIndex < grayscale.length; pixelIndex += 1) {
    const index = pixelIndex * 4;
    const luminance = Math.round(
      pixels[index] * 0.299 +
      pixels[index + 1] * 0.587 +
      pixels[index + 2] * 0.114,
    );
    grayscale[pixelIndex] = luminance;
    histogram[luminance] += 1;
  }

  const low = findHistogramPercentile(histogram, grayscale.length, 0.02);
  const high = findHistogramPercentile(histogram, grayscale.length, 0.98);
  if (high <= low) {
    return;
  }

  const range = high - low;
  for (let pixelIndex = 0; pixelIndex < grayscale.length; pixelIndex += 1) {
    const index = pixelIndex * 4;
    const contrasted = Math.max(
      0,
      Math.min(255, Math.round(((grayscale[pixelIndex] - low) * 255) / range)),
    );
    pixels[index] = contrasted;
    pixels[index + 1] = contrasted;
    pixels[index + 2] = contrasted;
  }
  context.putImageData(imageData, 0, 0);
}

function binarizeReceiptImage(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    throw new Error("画像の前処理を開始できませんでした。");
  }

  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const pixels = imageData.data;
  const grayscale = new Uint8Array(pixels.length / 4);
  const histogram = new Uint32Array(256);

  for (let pixelIndex = 0; pixelIndex < grayscale.length; pixelIndex += 1) {
    const index = pixelIndex * 4;
    const luminance = Math.round(
      pixels[index] * 0.299 +
      pixels[index + 1] * 0.587 +
      pixels[index + 2] * 0.114,
    );
    grayscale[pixelIndex] = luminance;
    histogram[luminance] += 1;
  }

  const threshold = findOtsuThreshold(histogram, grayscale.length);
  for (let pixelIndex = 0; pixelIndex < grayscale.length; pixelIndex += 1) {
    const value = grayscale[pixelIndex] <= threshold ? 0 : 255;
    const index = pixelIndex * 4;
    pixels[index] = value;
    pixels[index + 1] = value;
    pixels[index + 2] = value;
  }
  context.putImageData(imageData, 0, 0);
}

function invertReceiptImage(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    throw new Error("画像の前処理を開始できませんでした。");
  }

  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const pixels = imageData.data;
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 255 - pixels[index];
    pixels[index + 1] = 255 - pixels[index + 1];
    pixels[index + 2] = 255 - pixels[index + 2];
  }
  context.putImageData(imageData, 0, 0);
}

function findOtsuThreshold(histogram: Uint32Array, pixelCount: number) {
  let totalSum = 0;
  for (let value = 0; value < histogram.length; value += 1) {
    totalSum += value * histogram[value];
  }

  let backgroundWeight = 0;
  let backgroundSum = 0;
  let bestThreshold = 127;
  let bestVariance = -1;
  for (let threshold = 0; threshold < histogram.length; threshold += 1) {
    backgroundWeight += histogram[threshold];
    if (backgroundWeight === 0) {
      continue;
    }
    const foregroundWeight = pixelCount - backgroundWeight;
    if (foregroundWeight === 0) {
      break;
    }
    backgroundSum += threshold * histogram[threshold];
    const backgroundMean = backgroundSum / backgroundWeight;
    const foregroundMean = (totalSum - backgroundSum) / foregroundWeight;
    const difference = backgroundMean - foregroundMean;
    const variance = backgroundWeight * foregroundWeight * difference * difference;
    if (variance > bestVariance) {
      bestVariance = variance;
      bestThreshold = threshold;
    }
  }
  return bestThreshold;
}

function findHistogramPercentile(
  histogram: Uint32Array,
  pixelCount: number,
  percentile: number,
) {
  const threshold = Math.ceil(pixelCount * percentile);
  let cumulative = 0;
  for (let value = 0; value < histogram.length; value += 1) {
    cumulative += histogram[value];
    if (cumulative >= threshold) {
      return value;
    }
  }
  return histogram.length - 1;
}
