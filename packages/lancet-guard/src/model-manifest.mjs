// The one LANCET model this package release accepts: LANCET Nano v0.6.0 (Ettin-150m, 1,024-token
// single-window, GeGLU Hybrid-W8/INT8 ONNX).
//
// It is fetched as the release ZIP from the LANCET-model GitHub release, which is the project's
// official checksummed artifact. GitHub rather than Hugging Face, because GitHub is the host most
// likely to be reachable from a restricted network. The ZIP is refused unless its SHA-256 matches;
// only the files below are extracted from it, and each is refused unless its own digest matches.
// The release host is a transport, not a trust root: a new model needs a new package release that
// changes these values.

export const MODEL_ID = "lancet-nano-v0.6.0-int8";

export const MODEL_ARCHIVE = Object.freeze({
    url: "https://github.com/TannerMidd/LANCET-model/releases/download/v0.6.0/lancet-v0.6.0-nano-cpu-int8.zip",
    bytes: 159896526,
    sha256: "28eb0eb75f22d28f284a0f000835c1b6b5de20f56594ef52a5fa5a55aee071e3",
    /** Where the files sit inside the archive. */
    prefix: "lancet-v0.6.0-nano-cpu-int8/model/",
});

// The encoder, the head that pools and scores its output (the float32 export of `head.npz` that
// the release ships for non-Python runtimes, bit-for-bit the same values), the Ettin-150m
// tokenizer and the thresholds.
export const MODEL_FILES = Object.freeze({
    "encoder-int8.onnx": Object.freeze({
        bytes: 153033933,
        sha256: "71925e633be0e615a0957f337d5edd6069c149b728a9a8b2e5b735bad2925156",
    }),
    "head.bin": Object.freeze({
        bytes: 1576968,
        sha256: "5592c6decfb44f3f508b9da4d6ac7e457ef995cd5db59486f5d738c4828055f6",
    }),
    "head.json": Object.freeze({
        bytes: 1077,
        sha256: "4457323afcc254e358722028747d493aec18bd99bbe2ee4f2cd41528c2f49fd0",
    }),
    "tokenizer.json": Object.freeze({
        bytes: 3583327,
        sha256: "c7a995f78d60cc3c253902f4b5becfe2f9d0b44f78e6e2f81a343a0cb71789e6",
    }),
    "model.json": Object.freeze({
        bytes: 1810,
        sha256: "4e3ef4c870f049fccd5fd2a255cbeebbf6c6bb73db8f1f2599101b926b5196cf",
    }),
});
