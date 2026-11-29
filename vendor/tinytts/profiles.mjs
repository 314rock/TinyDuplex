export const MODEL_REPO = "Iam314rock/supertonic-3-st3";
export const MODEL_REVISION = "8dd77ff5e6f4b57282f76c676cd70379b08f2fd5";
export const DEFAULT_MODEL_BASE_URL = `https://huggingface.co/${MODEL_REPO}/resolve/${MODEL_REVISION}/`;

function defineProfile(id, name, file, bytes, sha256, w4a8) {
    const url = `${DEFAULT_MODEL_BASE_URL}${file}`;
    const cacheKey = `${url}?v=${sha256}`;
    return Object.freeze({ id, name, file, bytes, sha256, w4a8, url, cacheKey });
}

export const PROFILES = Object.freeze({
    small: defineProfile(
        "small",
        "Small",
        "small.st3",
        74_097_274,
        "1bcd435803c1c9d806a2dfc6799d6fbac0a928b9dca7435d141b45d8f62afafc",
        true,
    ),
    compact: defineProfile(
        "compact",
        "Compact",
        "compact.st3",
        81_859_450,
        "6c2cdd24f4aed55ddf164b12255fccd501c903d28c74f3790090062bf68aaaa2",
        true,
    ),
    balanced: defineProfile(
        "balanced",
        "Balanced",
        "balanced.st3",
        104_536_954,
        "48c2a613749e455e9b0eb45819b4e98b7ccba110ef8dee8644860520d6283abf",
        true,
    ),
    int8: defineProfile(
        "int8",
        "INT8",
        "int8.st3",
        133_897_082,
        "51fdc5ead8ddcff7eae97645b615581c613fb2cdb5d3246090dc2c2d7f0084a8",
        false,
    ),
    fp32: defineProfile(
        "fp32",
        "FP32",
        "fp32.st3",
        397_552_506,
        "1ebb1e03e9205c94479fc9dd6888d74dc6025543d20ba8dde3c55e44aa5fbc89",
        false,
    ),
});

export function resolveProfile(profileId, { baseUrl } = {}) {
    if (typeof profileId !== "string" || !Object.hasOwn(PROFILES, profileId)) {
        const valid = Object.keys(PROFILES).join(", ");
        throw new TypeError(`Unknown tinyTTS model profile "${String(profileId)}". Choose one of: ${valid}.`);
    }
    const profile = PROFILES[profileId];
    if (!baseUrl) return profile;
    const base = new URL(baseUrl, globalThis.location?.href ?? import.meta.url);
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    const url = new URL(profile.file, base).href;
    return Object.freeze({ ...profile, url });
}
