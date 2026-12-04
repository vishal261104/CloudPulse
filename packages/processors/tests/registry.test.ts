import { describe, expect, it } from 'vitest';
import { PermanentError } from '@cloudpulse/domain';
import { ProcessorRegistry, type IJobProcessor } from '../src/index.js';

describe('ProcessorRegistry', () => {
  it('registers and resolves processors by jobType', () => {
    const dummyProcessor: IJobProcessor = {
      jobType: 'PDF_PROCESSING',
      validateInput: () => {},
      process: async () => ({
        outputBuffer: Buffer.from('ok'),
        outputExtension: 'pdf',
        outputMimeType: 'application/pdf',
        summary: {},
      }),
    };

    const registry = new ProcessorRegistry().register(dummyProcessor);
    expect(registry.has('PDF_PROCESSING')).toBe(true);
    expect(registry.get('PDF_PROCESSING')).toBe(dummyProcessor);
    expect(registry.listSupportedJobTypes()).toEqual(['PDF_PROCESSING']);
  });

  it('throws PermanentError for unregistered job types', () => {
    const registry = new ProcessorRegistry();
    expect(() => registry.get('CSV_PROCESSING')).toThrow(PermanentError);
  });
});
