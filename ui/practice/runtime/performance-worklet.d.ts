export class PerformanceProcessor extends AudioWorkletProcessor {
  readonly frameOrigin: number;
  sampler: import('../../../lib/sampler/wasm-sampler.js').SampleEngine;
  recorder: import('../../../lib/sampler/wasm-sampler.js').SampleRecorder;
  sequencer: import('../../../lib/sequencer/wasm-sequencer.js').AudioSequenceEngine;
  native: import('../../../lib/performance/wasm-performance.js').NativePerformance;
  performancePort: MessagePort | null;
  disposed: boolean;
  processedFrames: number;
  nativeMode(): number;
  initializeOutput(options: object): void;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  performanceState(): object;
  command(message: { id: number; command: string; payload?: unknown }): void;
}
