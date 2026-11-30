// Modified by TinyDuplex to describe the browser synthesis timing fields.
export type SimdBuild = "simd128" | "relaxed-simd";
export type SynthesisMode = "float" | "w4a8-asym" | "w4a8-sym";
export type DenoisingSteps = 5 | 6 | 8;
export type ProfileId = "small" | "compact" | "balanced" | "int8" | "fp32";
export type ModelSource = Blob | string | URL | { url: string | URL; byteLength?: number };
export type StreamTextInput = string | Iterable<string> | AsyncIterable<string>;
export type PlayerState = "idle" | "playing" | "paused";

export interface ModelProfile {
    readonly id: ProfileId;
    readonly name: string;
    readonly file: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly w4a8: boolean;
    readonly url: string;
    readonly cacheKey: string;
}

export const MODEL_REPO: string;
export const MODEL_REVISION: string;
export const DEFAULT_MODEL_BASE_URL: string;
export const DEFAULT_CACHE_NAME: string;
export const PROFILES: Readonly<Record<ProfileId, ModelProfile>>;

export function resolveProfile(profileId: ProfileId, options?: { baseUrl?: string | URL }): ModelProfile;
export function isProfileCached(profileId: ProfileId, options?: { cacheName?: string }): Promise<boolean>;
export function clearModelCache(options?: { cacheName?: string }): Promise<boolean>;

export interface TinyTTSOptions {
    simd?: "auto" | SimdBuild;
    wasmBaseUrl?: string | URL;
    workerUrl?: string | URL;
}

export interface LoadProgress {
    loadedBytes: number;
    totalBytes: number;
}

export interface LoadOptions {
    onProgress?: (progress: LoadProgress) => void;
    signal?: AbortSignal;
    /** Cache URL-loaded models in browser Cache Storage (default false for load(), true for loadProfile()). */
    cache?: boolean;
    cacheKey?: string;
    cacheName?: string;
}

export interface LoadProfileOptions {
    onProgress?: (progress: LoadProgress) => void;
    signal?: AbortSignal;
    /** Cache the downloaded ST3 profile in browser Cache Storage (default true). */
    cache?: boolean;
    cacheName?: string;
    /** Override the base URL for self-hosted ST3 profiles. */
    baseUrl?: string | URL;
}

export interface ModelCapabilities {
    sampleRate: number;
    supportedModes: SynthesisMode[];
    simd: SimdBuild;
    streaming: boolean;
}

export interface LoadResult {
    simd: SimdBuild;
    loadMs: number;
    linearMemoryBytes: number;
    capabilities: ModelCapabilities;
    fromCache: boolean;
}

export interface LoadProfileResult extends LoadResult {
    profile: ProfileId;
}

export interface SynthesisOptions {
    language?: string;
    voice?: string;
    mode?: SynthesisMode;
    steps?: DenoisingSteps;
    speed?: number;
    seed?: number | bigint;
}

export interface StreamSynthesisOptions extends SynthesisOptions {
    signal?: AbortSignal;
    /** First-phrase timing, in milliseconds relative to the caller's performance.timeOrigin. */
    onFirstAudioStage?: (stage: "phrase_ready" | "wasm_start" | "wasm_end" | "first_pcm", at: number) => void;
    /** Maximum number of synthesized PCM chunks buffered ahead of consumption (default 4). */
    maxQueuedChunks?: number;
}

export interface SynthesisResult {
    pcm: Float32Array;
    sampleRate: number;
    duration: number;
    mode: SynthesisMode;
    steps: DenoisingSteps;
    first: boolean;
    synthesisMs: number;
    synthesisStartEpochMs: number;
    rtf: number;
    linearMemoryBytes: number;
    requestMs: number;
}

export interface StreamChunkResult {
    pcm: Float32Array;
    sampleRate: number;
    duration: number;
    chunkIndex: number;
    pauseMs: number;
    isLast: boolean;
    mode: SynthesisMode;
    steps: DenoisingSteps;
    first: boolean;
    synthesisMs: number;
    ttfaMs: number;
    synthesisStartEpochMs: number;
    rtf: number;
    linearMemoryBytes: number;
}

export interface PlayableAudioChunk {
    pcm: Float32Array;
    sampleRate: number;
    duration?: number;
    pauseMs?: number;
}

export interface RetainedAudio {
    pcm: Float32Array;
    sampleRate: number;
}

export interface AudioStreamPlayerOptions {
    /** Maximum seconds of scheduled audio ahead of playhead before applying backpressure (default 12). */
    maxBufferedSeconds?: number;
    /** Minimum scheduling lead time in seconds (default 0.02). */
    leadTimeSeconds?: number;
    /** Optional caller-managed AudioContext. */
    audioContext?: AudioContext;
    onStateChange?: (state: PlayerState) => void;
}

export interface PlayOptions {
    signal?: AbortSignal;
    /** Keep merged PCM for replay (default false to keep memory flat in long sessions). */
    retainAudio?: boolean;
    onChunk?: (chunk: StreamChunkResult | PlayableAudioChunk) => void;
}

export interface PlayResult {
    chunks: number;
    duration: number;
    played: boolean;
    interrupted: boolean;
    audio: RetainedAudio | null;
}

export function joinAudioChunks(chunks: Array<{ pcm: Float32Array; pauseMs?: number }>, sampleRate: number): Float32Array;

export class AudioStreamPlayer {
    constructor(options?: AudioStreamPlayerOptions);
    readonly state: PlayerState;
    readonly bufferedSeconds: number;
    readonly retainedAudio: RetainedAudio | null;
    unlock(): Promise<boolean>;
    play(
        input: PlayableAudioChunk | Iterable<PlayableAudioChunk> | AsyncIterable<PlayableAudioChunk>,
        options?: PlayOptions,
    ): Promise<PlayResult>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    stop(): void;
    clearRetainedAudio(): void;
    dispose(): void;
}

export class IncrementalSegmenter {
    constructor(options?: { language?: string });
    push(delta: string): string[];
    flush(): string[];
    reset(): void;
}

export class TinyTTS {
    constructor(options?: TinyTTSOptions);
    load(source: ModelSource, options?: LoadOptions): Promise<LoadResult>;
    loadProfile(profileId: ProfileId, options?: LoadProfileOptions): Promise<LoadProfileResult>;
    synthesize(text: string, options?: SynthesisOptions): Promise<SynthesisResult>;
    synthesizeStream(input: StreamTextInput, options?: StreamSynthesisOptions): AsyncGenerator<StreamChunkResult, void, void>;
    dispose(): void;
}
