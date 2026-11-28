// The Node runtime must give the answers LANCET Nano's Python runtime gives. The fixture was
// recorded with Nano v0.6.0's classify.py (ettin-hybrid-w8-1, single-window 1,024 tokens) over
// authored commands chosen to stress the tokenizer and truncation contract: Unicode letters and
// digits, NFC combining marks, emoji, every whitespace class the two regex engines disagree on,
// special-token spellings (including `[MASK]` with `lstrip: true`), multi-space added tokens,
// PowerShell and cmd, unsupported shells, inputs spanning the 1,024-token limit, and inputs at
// and past the 8,192-byte limit. Command strings are model inputs only and are never executed.
//
// The model is not in the package, so these run when LANCET_MODEL_DIR points at a verified copy
// (the release ZIP's model/ directory, or what /lancet-guard setup installs) and are skipped
// otherwise.

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { LancetClassifier, loadTokenizer, readVerified } from "../src/classifier.mjs";

const REAL = process.env.LANCET_MODEL_DIR;
const skip = !REAL && "LANCET_MODEL_DIR not set";
const { cases } = JSON.parse(fs.readFileSync(new URL("./fixtures/parity.json", import.meta.url), "utf8"));

describe("parity with LANCET Nano's Python runtime", { skip }, () => {
    it("tokenizes and enforces the 1,024-token contract exactly as classify.py does", () => {
        const meta = JSON.parse(readVerified(REAL, "model.json").toString("utf8"));
        const classifier = new LancetClassifier(meta, loadTokenizer(REAL));
        for (const row of cases) {
            const encoded = classifier.encode(row.command, row.shell);
            const label = JSON.stringify(row.command).slice(0, 80);
            if (row.ids) {
                assert.deepEqual(encoded.ids, row.ids, label);
                assert.equal(encoded.truncated, row.truncated, `${label} truncated`);
                assert.equal(encoded.windows, row.windows, `${label} windows`);
            } else {
                assert.equal(encoded.reason, row.reason, label);
            }
        }
    });

    it("scores and decides as classify.py does, on the CPU", async (t) => {
        // The fixture was recorded on Linux x64. ONNX Runtime picks quantized MatMulNBits / INT8
        // kernels by CPU instruction set: on x64 scores match within machine precision, while ARM64
        // (Apple Silicon) measured up to ~0.80 logits (~0.14 sigmoid score near logit 0) from x64.
        // Token ids are checked bit-for-bit above and the head is identical float64 math everywhere.
        // Logits must stay within 1.0 everywhere (0.25 on x64), and decisions must match for every
        // x64 case and every non-x64 case at least 0.25 logits away from a threshold.
        const sameArch = process.arch === "x64";
        const tolerance = sameArch ? 0.05 : 0.2;
        const logitTolerance = sameArch ? 0.25 : 1;
        const bandMargin = sameArch ? 0 : 0.25;
        const ort = createRequire(import.meta.url)("onnxruntime-node");
        const classifier = await LancetClassifier.load(REAL, ort);
        const { reviewLogitThreshold, riskyLogitThreshold } = classifier.meta;
        const decisions = [];
        const scores = [];
        let largest = 0;
        let largestLogit = 0;
        try {
            for (const row of cases) {
                const result = await classifier.score(row.command, row.shell);
                const label = JSON.stringify(row.command).slice(0, 80);
                assert.equal(result.executionAuthorized, false);
                const nearThreshold =
                    typeof row.riskLogit === "number" &&
                    Math.min(
                        Math.abs(row.riskLogit - reviewLogitThreshold),
                        Math.abs(row.riskLogit - riskyLogitThreshold),
                    ) < bandMargin;
                if (result.classification !== row.classification && !nearThreshold) {
                    decisions.push(`${label}: ${result.classification} vs ${row.classification}`);
                }

                if (row.score === null || result.score === null) {
                    if (row.score !== result.score) {
                        scores.push(`${label}: ${result.score} vs ${row.score}`);
                    }

                    continue;
                }

                const difference = Math.abs(result.score - row.score);
                const logitDifference = Math.abs(result.riskLogit - row.riskLogit);
                largest = Math.max(largest, difference);
                largestLogit = Math.max(largestLogit, logitDifference);
                if (difference >= tolerance || !(logitDifference < logitTolerance)) {
                    scores.push(
                        `${label}: ${result.score} vs ${row.score}, logit ${result.riskLogit} vs ${row.riskLogit}`,
                    );
                }
            }
        } finally {
            await classifier.release();
        }

        t.diagnostic(
            `${process.platform}/${process.arch}: largest score difference ${largest}, risk logit ${largestLogit}`,
        );
        assert.deepEqual(decisions, [], "decisions differ from classify.py");
        assert.deepEqual(scores, [], `scores differ by ${tolerance} or logits by ${logitTolerance} or more`);
    });

    it("refuses a model file that does not match its pinned digest", () => {
        const copy = fs.mkdtempSync(path.join(os.tmpdir(), "lancet-tamper-"));
        try {
            const bytes = fs.readFileSync(path.join(REAL, "model.json"));
            bytes[bytes.length - 2] ^= 1;
            fs.writeFileSync(path.join(copy, "model.json"), bytes);
            assert.throws(() => readVerified(copy, "model.json"), /checksum/u);
        } finally {
            fs.rmSync(copy, { recursive: true, force: true });
        }
    });
});
