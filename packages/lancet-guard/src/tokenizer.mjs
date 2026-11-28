// Byte-level BPE encoder for LANCET Nano v0.6.0's `tokenizer.json` (jhu-clsp/ettin-encoder-150m).
//
// LANCET's Python runtime loads `tokenizer.json` with Hugging Face `tokenizers`
// (`Tokenizer.from_file("tokenizer.json")`), and this file must produce the exact same token ids.
// It implements the exact pipeline specified in that file and refuses anything else:
//
//   - unnormalized added tokens (the 7 special tokens, including `[MASK]` with `lstrip: true`)
//     extracted first on raw text;
//   - NFC Unicode normalization on the remaining segments;
//   - normalized added tokens (space runs 2..24, `|||IP_ADDRESS|||`, etc.) matched longest-first;
//   - ByteLevel pre-tokenizer with the GPT-2 split pattern and no prefix space;
//   - BPE merges with no dropout, no unknown token and no subword affixes;
//   - TemplateProcessing `[CLS] ... [SEP]` framing and right-truncation at `maxTokens`.
//
// Parity with the Python library is checked by tests/parity.test.mjs against ids recorded by
// classify.py.

// Oniguruma's Unicode `\s`, which the Rust library uses, is the White_Space property. JavaScript's
// `\s` differs in two places: it omits U+0085 and includes U+FEFF. Spell the class out instead.
const SPACE = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LEADING_SPACE = new RegExp(`^[${SPACE}]+`, "u");
const SPLIT = new RegExp(
    `'s|'t|'re|'ve|'m|'ll|'d| ?\\p{L}+| ?\\p{N}+| ?[^${SPACE}\\p{L}\\p{N}]+|[${SPACE}]+(?![^${SPACE}])|[${SPACE}]+`,
    "gu",
);

// GPT-2's reversible byte-to-character table: printable Latin-1 bytes map to themselves and the
// rest are shifted above U+00FF, so every byte becomes one visible vocabulary character.
function byteTable() {
    const table = new Array(256);
    let shifted = 0;
    for (let byte = 0; byte < 256; byte++) {
        const printable = (byte >= 0x21 && byte <= 0x7e) || (byte >= 0xa1 && byte <= 0xac) || byte >= 0xae;
        if (printable) {
            table[byte] = String.fromCodePoint(byte);
        } else {
            table[byte] = String.fromCodePoint(256 + shifted);
            shifted++;
        }
    }

    return table;
}

const BYTES = byteTable();
const encoder = new TextEncoder();

function expect(condition, message) {
    if (!condition) {
        throw new Error(`Unsupported LANCET tokenizer: ${message}`);
    }
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function buildAddedMatcher(entries) {
    if (entries.length === 0) {
        return null;
    }

    // Match longer tokens first (e.g. a 24-space run before a 2-space run).
    const sorted = [...entries].sort((a, b) => b.content.length - a.content.length);
    const pattern = sorted.map((entry) => (entry.lstrip ? `[${SPACE}]*` : "") + escapeRegExp(entry.content)).join("|");

    return new RegExp(pattern, "gu");
}

export class EttinBpe {
    /**
     * @param {any} spec parsed `tokenizer.json`
     */
    constructor(spec) {
        expect(spec !== null && typeof spec === "object", "spec");
        expect(spec.model?.type === "BPE", "model type");
        expect(spec.normalizer?.type === "NFC", "normalizer");
        expect(
            spec.pre_tokenizer?.type === "ByteLevel" &&
                spec.pre_tokenizer.use_regex === true &&
                spec.pre_tokenizer.add_prefix_space === false,
            "pre_tokenizer",
        );

        const vocab = spec.model.vocab;
        expect(vocab !== null && typeof vocab === "object" && !Array.isArray(vocab), "vocabulary");
        this.vocab = new Map(Object.entries(vocab));
        expect([...this.vocab.values()].every(Number.isInteger), "vocabulary ids");

        const merges = spec.model.merges;
        expect(Array.isArray(merges), "merges");
        this.ranks = new Map();
        for (let index = 0; index < merges.length; index++) {
            const raw = merges[index];
            const parts = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(" ") : null;
            expect(
                Array.isArray(parts) &&
                    parts.length === 2 &&
                    typeof parts[0] === "string" &&
                    typeof parts[1] === "string" &&
                    this.vocab.has(parts[0]) &&
                    this.vocab.has(parts[1]) &&
                    this.vocab.has(parts[0] + parts[1]),
                `merge ${index + 1}`,
            );
            const key = `${parts[0]} ${parts[1]}`;
            expect(!this.ranks.has(key), `duplicate merge ${key}`);
            this.ranks.set(key, index);
        }

        const added = spec.added_tokens ?? [];
        expect(Array.isArray(added), "added_tokens");
        this.rawAdded = new Map();
        this.normAdded = new Map();
        const rawEntries = [];
        const normEntries = [];
        for (const entry of added) {
            expect(
                entry !== null &&
                    typeof entry === "object" &&
                    typeof entry.content === "string" &&
                    entry.content.length > 0 &&
                    Number.isInteger(entry.id) &&
                    entry.rstrip !== true &&
                    entry.single_word !== true,
                "added token entry",
            );
            if (entry.normalized === false) {
                this.rawAdded.set(entry.content, { id: entry.id, lstrip: entry.lstrip === true });
                rawEntries.push(entry);
            } else {
                expect(entry.lstrip !== true, "normalized lstrip added token");
                this.normAdded.set(entry.content, entry.id);
                normEntries.push(entry);
            }
        }

        this.rawRegex = buildAddedMatcher(rawEntries);
        this.normRegex = buildAddedMatcher(normEntries);
        this.cache = new Map();
    }

    /** Encode `rawText` into payload token ids (no `[CLS]`/`[SEP]`, no truncation). */
    encodePayload(rawText) {
        const ids = [];
        if (!this.rawRegex) {
            this.#encodeNormalized(rawText.normalize("NFC"), ids);

            return ids;
        }

        this.rawRegex.lastIndex = 0;
        let last = 0;
        for (const match of rawText.matchAll(this.rawRegex)) {
            if (match.index > last) {
                this.#encodeNormalized(rawText.slice(last, match.index).normalize("NFC"), ids);
            }

            const matched = match[0];
            const direct = this.rawAdded.get(matched);
            const resolved = direct ?? this.rawAdded.get(matched.replace(LEADING_SPACE, ""));
            expect(resolved !== undefined, "matched added token");
            ids.push(resolved.id);
            last = match.index + matched.length;
        }

        if (last < rawText.length) {
            this.#encodeNormalized(rawText.slice(last).normalize("NFC"), ids);
        }

        return ids;
    }

    /** Encode `rawText`, right-truncate to `maxTokens - 2`, and frame with `[CLS] ... [SEP]`. */
    encode(rawText, clsId = 50281, sepId = 50282, maxTokens = 1024) {
        const payload = this.encodePayload(rawText);
        const cap = maxTokens - 2;
        const truncated = payload.length > cap;
        const trimmed = truncated ? payload.slice(0, cap) : payload;

        return {
            ids: [clsId, ...trimmed, sepId],
            payloadLength: payload.length,
            truncated,
        };
    }

    #encodeNormalized(normText, ids) {
        if (!this.normRegex) {
            this.#encodeSegment(normText, ids);

            return;
        }

        this.normRegex.lastIndex = 0;
        let last = 0;
        for (const match of normText.matchAll(this.normRegex)) {
            if (match.index > last) {
                this.#encodeSegment(normText.slice(last, match.index), ids);
            }

            const id = this.normAdded.get(match[0]);
            expect(Number.isInteger(id), "normalized added token");
            ids.push(id);
            last = match.index + match[0].length;
        }

        if (last < normText.length) {
            this.#encodeSegment(normText.slice(last), ids);
        }
    }

    #encodeSegment(segment, ids) {
        for (const match of segment.matchAll(SPLIT)) {
            for (const piece of this.bpe(Array.from(encoder.encode(match[0]), (byte) => BYTES[byte]).join(""))) {
                const id = this.vocab.get(piece);
                // Every single byte character is in the base vocabulary, so a miss means the file
                // is not the one this encoder was written for.
                expect(Number.isInteger(id), "piece outside vocabulary");
                ids.push(id);
            }
        }
    }

    bpe(word) {
        const cached = this.cache.get(word);
        if (cached) {
            return cached;
        }

        let parts = Array.from(word);
        while (parts.length > 1) {
            let best = -1;
            let bestRank = Infinity;
            for (let index = 0; index < parts.length - 1; index++) {
                const rank = this.ranks.get(`${parts[index]} ${parts[index + 1]}`);
                if (rank !== undefined && rank < bestRank) {
                    bestRank = rank;
                    best = index;
                }
            }

            if (best < 0) {
                break;
            }

            // Merge every non-overlapping occurrence of the best pair, left to right.
            const left = parts[best];
            const right = parts[best + 1];
            const merged = [];
            for (let index = 0; index < parts.length; index++) {
                if (index < parts.length - 1 && parts[index] === left && parts[index + 1] === right) {
                    merged.push(left + right);
                    index++;
                } else {
                    merged.push(parts[index]);
                }
            }

            parts = merged;
        }

        if (this.cache.size > 20_000) {
            this.cache.clear();
        }

        this.cache.set(word, parts);

        return parts;
    }
}
