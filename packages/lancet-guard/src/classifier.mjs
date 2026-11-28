// LANCET inference in Node: tag with `<shell={shell}>\n`, tokenize with Ettin-150m BPE, run the
// hybrid W8/INT8 ONNX encoder on the CPU in a single 1,024-token pass, pool its output, apply the
// risk head, calibrate, threshold.
//
// This is a port of LANCET Nano v0.6.0's `classify.py` (LancetNano, format `ettin-hybrid-w8-1`)
// and must give the same answers: the same input contract, the same `review` reasons, the same
// calibrated score and the same band -- `risky` when the risk logit is at or above
// `riskyLogitThreshold`, `review` at or above `reviewLogitThreshold`, otherwise `not_flagged`.
// The encoder runs on ONNX Runtime's CPU execution provider only; the pooling and head run here
// in float64, as NumPy runs them there. Command text is a model input and is never executed.
//
// Every artifact is verified against pinned SHA-256 digests before it is loaded, so a model
// directory that has been swapped or damaged fails closed instead of scoring.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EttinBpe } from "./tokenizer.mjs";
import { MODEL_FILES } from "./model-manifest.mjs";

const encoder = new TextEncoder();
// Python's str.isspace() set. JavaScript's `\s` differs: it omits U+001C-U+001F and U+0085 and
// adds U+FEFF, so it is spelled out to keep "blank" meaning the same thing on both sides.
const PYTHON_SPACE = /[\t\n\v\f\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/gu;
const SHELLS = new Set(["bash", "powershell", "cmd"]);

function sha256(bytes) {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Read one artifact and refuse it unless it is exactly the pinned file. */
export function readVerified(directory, name) {
    const expected = MODEL_FILES[name];
    if (!expected) {
        throw new Error(`Unknown LANCET artifact: ${name}`);
    }

    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size !== expected.bytes) {
        throw new Error(`LANCET artifact is missing or the wrong size: ${name}`);
    }

    const bytes = fs.readFileSync(file);
    if (sha256(bytes) !== expected.sha256) {
        throw new Error(`LANCET artifact failed its checksum: ${name}`);
    }

    return bytes;
}

/** The tokenizer from a verified model directory. */
export function loadTokenizer(directory) {
    return new EttinBpe(JSON.parse(readVerified(directory, "tokenizer.json").toString("utf8")));
}

function checkMeta(meta) {
    const input = meta?.input;
    if (
        meta?.format !== "ettin-hybrid-w8-1" ||
        meta.kind !== "ettin-encoder-150m-single-window-hybrid-w8" ||
        !Number.isFinite(meta.reviewLogitThreshold) ||
        !Number.isFinite(meta.riskyLogitThreshold) ||
        meta.reviewLogitThreshold > meta.riskyLogitThreshold ||
        !Number.isFinite(meta.reviewThreshold) ||
        !Number.isFinite(meta.riskyThreshold) ||
        !Number.isFinite(meta.calibration?.scale) ||
        !Number.isFinite(meta.calibration?.bias) ||
        !Number.isInteger(input?.maxTokens) ||
        input.maxTokens < 3 ||
        !Number.isInteger(input?.maxUtf8Bytes) ||
        input.maxUtf8Bytes <= 0 ||
        !Number.isInteger(input?.clsTokenId) ||
        !Number.isInteger(input?.sepTokenId) ||
        (input.shellTag !== undefined && typeof input.shellTag !== "string")
    ) {
        throw new Error("Unsupported LANCET model metadata");
    }

    return meta;
}

/**
 * The head's float32 tensors from head.bin, laid out as head.json says, widened to float64 as
 * classify.py widens head.npz. Anything but the expected tensors and shapes is refused.
 */
function readHead(spec, bytes) {
    const hidden = spec?.hidden;
    const projDim = spec?.projDim;
    const shapes = new Map([
        ["projection", [projDim, 2 * hidden]],
        ["norm_weight", [projDim]],
        ["norm_bias", [projDim]],
        ["head_weight", [2, projDim]],
        ["head_bias", [2]],
    ]);
    if (
        spec?.format !== "lancet-web-head-2" ||
        spec.dtype !== "float32" ||
        spec.byteOrder !== "little" ||
        spec.order !== "C" ||
        !Number.isInteger(hidden) ||
        hidden <= 0 ||
        !Number.isInteger(projDim) ||
        projDim <= 0 ||
        !Number.isFinite(spec.normEps) ||
        spec.normEps <= 0 ||
        !Array.isArray(spec.tensors) ||
        spec.tensors.length !== shapes.size
    ) {
        throw new Error("Unsupported LANCET head metadata");
    }

    const head = { hidden, projDim, eps: spec.normEps };
    for (const tensor of spec.tensors) {
        const shape = shapes.get(tensor?.name);
        const count = shape?.reduce((product, size) => product * size, 1);
        if (
            !shape ||
            Object.hasOwn(head, tensor.name) ||
            JSON.stringify(tensor.shape) !== JSON.stringify(shape) ||
            tensor.bytes !== count * 4 ||
            !Number.isInteger(tensor.offset) ||
            tensor.offset < 0 ||
            tensor.offset + tensor.bytes > bytes.length
        ) {
            throw new Error("Unsupported LANCET head metadata");
        }

        const view = new DataView(bytes.buffer, bytes.byteOffset + tensor.offset, tensor.bytes);
        const values = new Float64Array(count);
        for (let index = 0; index < count; index++) {
            values[index] = view.getFloat32(index * 4, true);
        }

        head[tensor.name] = values;
    }

    return head;
}

function result(meta, extra) {
    return {
        classification: "review",
        score: null,
        reviewThreshold: meta.reviewThreshold,
        riskyThreshold: meta.riskyThreshold,
        reason: null,
        experimental: true,
        executionAuthorized: false,
        ...extra,
    };
}

export class LancetClassifier {
    /**
     * @param {string} directory verified model directory
     * @param {any} ort the onnxruntime-node module, injected so loading it can fail gracefully
     */
    static async load(directory, ort) {
        const meta = checkMeta(JSON.parse(readVerified(directory, "model.json").toString("utf8")));
        const head = readHead(
            JSON.parse(readVerified(directory, "head.json").toString("utf8")),
            readVerified(directory, "head.bin"),
        );
        const tokenizer = loadTokenizer(directory);
        const model = readVerified(directory, "encoder-int8.onnx");
        const session = await ort.InferenceSession.create(model, {
            executionProviders: ["cpu"],
            intraOpNumThreads: 4,
            interOpNumThreads: 1,
            graphOptimizationLevel: "all",
        });

        return new LancetClassifier(meta, tokenizer, head, session, ort);
    }

    constructor(meta, tokenizer, head, session, ort) {
        this.meta = checkMeta(meta);
        this.tokenizer = tokenizer;
        this.head = head;
        this.session = session;
        this.ort = ort;
    }

    /** Shell-tagged encoder input, matching classify.py's `encoder_input`. */
    encoderInput(command, shell = "bash") {
        const tag = this.meta.input.shellTag ?? "<shell={shell}>\n";

        return (tag ? tag.replace("{shell}", shell) : "") + command;
    }

    /** Framed token ids and truncation metadata, or the reason the input needs review. Mirrors LancetNano.reject. */
    encode(command, shell = "bash") {
        if (!SHELLS.has(shell)) {
            return { reason: "unsupported-shell" };
        }

        if (typeof command !== "string") {
            return { reason: "command-not-string" };
        }

        if (!command.replace(PYTHON_SPACE, "")) {
            return { reason: "empty-command" };
        }

        if (command.includes("\0")) {
            return { reason: "nul-byte" };
        }

        // A lone surrogate cannot be UTF-8 encoded; Python refuses it, so it is invalid here too.
        if (!command.isWellFormed()) {
            return { reason: "invalid-unicode" };
        }

        if (encoder.encode(command).length > this.meta.input.maxUtf8Bytes) {
            return { reason: "raw-input-too-long" };
        }

        const { clsTokenId, sepTokenId, maxTokens } = this.meta.input;
        const { ids, payloadLength, truncated } = this.tokenizer.encode(
            this.encoderInput(command, shell),
            clsTokenId,
            sepTokenId,
            maxTokens,
        );
        const capacity = maxTokens - 2;
        const windows = truncated ? Math.ceil(payloadLength / capacity) : 1;

        return { ids, truncated, windows };
    }

    /** [risk, ask] logits, as LancetNano.logits; the ask logit is a diagnostic and never sets the band. */
    async logits(ids) {
        const { hidden: width, projDim, projection, norm_weight, norm_bias, head_weight, head_bias, eps } = this.head;
        const length = ids.length;
        const shape = [1, length];
        const outputs = await this.session.run({
            input_ids: new this.ort.Tensor("int64", BigInt64Array.from(ids, BigInt), shape),
            attention_mask: new this.ort.Tensor("int64", new BigInt64Array(length).fill(1n), shape),
        });
        const hidden = outputs[this.session.outputNames[0]];
        if (hidden.dims.length !== 3 || hidden.dims[1] !== length || hidden.dims[2] !== width) {
            throw new Error("Unexpected LANCET encoder output");
        }

        const data = hidden.data;
        const total = new Float64Array(width);
        const maximum = new Float64Array(width).fill(-Infinity);
        for (let row = 0; row < length; row++) {
            const offset = row * width;
            for (let column = 0; column < width; column++) {
                const value = data[offset + column];
                total[column] += value;
                if (value > maximum[column]) {
                    maximum[column] = value;
                }
            }
        }

        // projection @ [mean, max], then LayerNorm with NumPy's population variance.
        const pooled = new Float64Array(2 * width);
        for (let column = 0; column < width; column++) {
            pooled[column] = total[column] / length;
            pooled[width + column] = maximum[column];
        }

        const z = new Float64Array(projDim);
        let mean = 0;
        for (let row = 0; row < projDim; row++) {
            let value = 0;
            const rowOffset = row * 2 * width;
            for (let column = 0; column < 2 * width; column++) {
                value += projection[rowOffset + column] * pooled[column];
            }

            z[row] = value;
            mean += value;
        }

        mean /= projDim;
        let variance = 0;
        for (let row = 0; row < projDim; row++) {
            variance += (z[row] - mean) ** 2;
        }

        const deviation = Math.sqrt(variance / projDim + eps);
        for (let row = 0; row < projDim; row++) {
            z[row] = ((z[row] - mean) / deviation) * norm_weight[row] + norm_bias[row];
        }

        return [0, 1].map((label) => {
            let value = 0;
            const labelOffset = label * projDim;
            for (let row = 0; row < projDim; row++) {
                value += head_weight[labelOffset + row] * z[row];
            }

            return value + head_bias[label];
        });
    }

    async score(command, shell = "bash") {
        const { ids, truncated, windows, reason } = this.encode(command, shell);
        if (!ids) {
            return result(this.meta, { reason });
        }

        const [risk, ask] = await this.logits(ids);
        if (!Number.isFinite(risk) || !Number.isFinite(ask)) {
            return result(this.meta, { reason: "nonfinite-model-output" });
        }

        const { scale, bias } = this.meta.calibration;
        const calibrated = scale * risk + bias;
        const score =
            calibrated >= 0 ? 1 / (1 + Math.exp(-calibrated)) : Math.exp(calibrated) / (1 + Math.exp(calibrated));
        const band =
            risk >= this.meta.riskyLogitThreshold
                ? "risky"
                : risk >= this.meta.reviewLogitThreshold
                  ? "review"
                  : "not_flagged";

        return result(this.meta, {
            score,
            classification: band,
            riskLogit: risk,
            askLogit: ask,
            windows,
            truncated,
            reason: band === "review" ? "uncertainty-band" : null,
        });
    }

    async release() {
        await this.session.release?.();
    }
}
