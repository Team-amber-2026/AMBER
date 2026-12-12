# 合計金額OCRのローカル診断（#61）

`npm --prefix frontend run dev` で開発サーバーを起動し、ローカルのページで開発者ツールのコンソールを開く。以下を実行して、ローカルにある評価画像を選ぶ。クリップボードから貼り付ける場合は内容を確認する。

```js
const { runReceiptOcr } = await import("/src/ocr/receiptOcr.ts");
const input = document.createElement("input");
input.type = "file";
input.accept = "image/*";
input.multiple = true;
input.addEventListener("change", async () => {
  const files = Array.from(input.files).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true })
  );
  for (const [index, file] of files.entries()) {
    await runReceiptOcr(file, undefined, undefined, undefined, (diagnostic) => {
      console.log({ sample: index + 1, ...diagnostic });
    });
  }
}, { once: true });
input.click();
```

アプリの通常画面では診断を実行しない。診断は開発モードで第5引数のコールバックを指定した場合だけ利用できる。上記の例の出力先は手元のブラウザのコンソールのみ。画像はブラウザ内で処理し、診断には画像・ファイル名・OCR全文・店舗名・住所・購入明細を含めない。金額や候補の生データも、共有画面、GitHub、共有ストレージに載せない。測定後はコンソールを消去する。

- `passes` は実行した認識パス。各パスの認識時間、候補額、候補信頼度、根拠、投票数、グループの得点、採否理由を示す。税率別対象額を総額とする根拠が不足している場合や複数税率の場合は、読み取れた対象額を `rejectedTaxBaseAmounts` に出す。
- `sameLineLabel` は合計ラベルと候補が同じ行、`adjacentLineLabel` はラベル後の最初の空白でない行。通貨表記のない隣接行は弱い候補として扱う。 `splitLineLabel` はラベルの近くで、通貨付きの先頭桁と直後の3桁に分かれた候補。 `subtotalPlusTax` は隣接する明示的な小計・税額で補った値、または印字された金額を税の内訳で裏付けた候補。 `taxBase` と `repeatedAmount` は推定候補。 `noEligibleAmount` は抽出可能な候補なしを表し、該当する数字が画像やOCR出力になかったことまでは示さない。
- `rerunReasons` は下半分の再認識を試みた理由。 `selected` は実際の最終候補と統合後の信頼度。 `elapsedMs` はOCR実行開始から最終候補が決まるまでで、Worker待ち行列と後処理を含まない。 `recognitionMs` は各 `recognize` 呼び出しの所要時間。

再測定時は、同じ端末・ブラウザ・画像順・手動範囲指定なしで比較する。初回（新規ブラウザプロファイル）と、同じWorkerを再利用する2枚目以降の所要時間を分ける。修正前の期待失敗2件は診断のコミットで再現でき、金額選択の修正後は同じ入力の通常テストで検証する。
