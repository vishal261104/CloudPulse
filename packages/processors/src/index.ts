import { PermanentError, ValidationError, type JobEntity, type JobType } from '@cloudpulse/domain';
import { BulkEmailSimulationProcessor } from './bulkEmailProcessor.js';
import { CsvProcessor } from './csvProcessor.js';
import { FileTransformProcessor } from './fileTransformProcessor.js';
import { ImageCompressionProcessor } from './imageProcessor.js';
import { PdfProcessor } from './pdfProcessor.js';

export * from './errors.js';
export * from './pdfProcessor.js';
export * from './imageProcessor.js';
export * from './csvProcessor.js';
export * from './bulkEmailProcessor.js';
export * from './fileTransformProcessor.js';

export interface ProcessorContext {
  job: JobEntity;
  inputBuffer: Buffer | null;
  signal: AbortSignal;
  reportProgress: (percent: number, message: string) => Promise<void>;
  isCancellationRequested: () => Promise<boolean>;
}

export interface ProcessorResult {
  outputBuffer: Buffer;
  outputExtension: string;
  outputMimeType: string;
  summary: Record<string, unknown>;
}

export interface IJobProcessor {
  readonly jobType: JobType;
  validateInput(payload: Record<string, unknown>, hasInputFile: boolean): void;
  process(ctx: ProcessorContext): Promise<ProcessorResult>;
}

export class ProcessorRegistry {
  private readonly processors = new Map<JobType, IJobProcessor>();

  register(processor: IJobProcessor): this {
    if (this.processors.has(processor.jobType)) {
      throw new ValidationError(`Processor already registered for jobType ${processor.jobType}`);
    }
    this.processors.set(processor.jobType, processor);
    return this;
  }

  get(jobType: JobType): IJobProcessor {
    const processor = this.processors.get(jobType);
    if (!processor) {
      throw new PermanentError(
        `No processor registered for jobType ${jobType}`,
        'UNSUPPORTED_JOB_TYPE',
      );
    }
    return processor;
  }

  has(jobType: JobType): boolean {
    return this.processors.has(jobType);
  }

  listSupportedJobTypes(): JobType[] {
    return Array.from(this.processors.keys());
  }
}

export function createDefaultProcessorRegistry(): ProcessorRegistry {
  return new ProcessorRegistry()
    .register(new PdfProcessor())
    .register(new ImageCompressionProcessor())
    .register(new CsvProcessor())
    .register(new BulkEmailSimulationProcessor())
    .register(new FileTransformProcessor());
}
