import { DefaultAzureCredential } from '@azure/identity';
import {
  BlobSASPermissions,
  BlobServiceClient,
  SASProtocol,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
} from '@azure/storage-blob';
import { NotFoundError, TransientError, type IBlobStorageService, type UploadStreamOptions } from '@cloudpulse/domain';

export interface AzureBlobStorageOptions {
  connectionString?: string;
  accountName?: string;
  uploadsContainer?: string;
  outputsContainer?: string;
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export class AzureBlobStorageService implements IBlobStorageService {
  private readonly client: BlobServiceClient;
  private readonly isConnectionString: boolean;

  constructor(options: AzureBlobStorageOptions) {
    if (options.connectionString) {
      this.client = BlobServiceClient.fromConnectionString(options.connectionString);
      this.isConnectionString = true;
    } else if (options.accountName) {
      this.client = new BlobServiceClient(
        `https://${options.accountName}.blob.core.windows.net`,
        new DefaultAzureCredential(),
      );
      this.isConnectionString = false;
    } else {
      throw new Error(
        'Either AZURE_STORAGE_CONNECTION_STRING or AZURE_STORAGE_ACCOUNT_NAME is required when STORAGE_PROVIDER=azure',
      );
    }
  }

  async upload(options: UploadStreamOptions): Promise<{ blobPath: string; sizeBytes: number }> {
    try {
      const containerClient = this.client.getContainerClient(options.container);
      if (!(await containerClient.exists())) {
        await containerClient.createIfNotExists();
      }
      const blockBlob = containerClient.getBlockBlobClient(options.blobPath);

      const buffer = Buffer.isBuffer(options.data)
        ? options.data
        : await streamToBuffer(options.data);

      await blockBlob.uploadData(buffer, {
        blobHTTPHeaders: { blobContentType: options.contentType },
      });

      return { blobPath: options.blobPath, sizeBytes: buffer.byteLength };
    } catch (err) {
      throw new TransientError('Azure Blob upload failed', 'BLOB_UPLOAD_ERROR', undefined, err);
    }
  }

  async downloadBuffer(container: string, blobPath: string): Promise<Buffer> {
    try {
      const containerClient = this.client.getContainerClient(container);
      const blobClient = containerClient.getBlobClient(blobPath);
      return await blobClient.downloadToBuffer();
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404) {
        throw new NotFoundError(`Blob not found: ${container}/${blobPath}`);
      }
      throw new TransientError('Azure Blob download failed', 'BLOB_DOWNLOAD_ERROR', { status }, err);
    }
  }

  async deleteIfExists(container: string, blobPath: string): Promise<void> {
    try {
      const containerClient = this.client.getContainerClient(container);
      await containerClient.getBlobClient(blobPath).deleteIfExists();
    } catch (err) {
      throw new TransientError('Azure Blob delete failed', 'BLOB_DELETE_ERROR', undefined, err);
    }
  }

  async generateReadSasUrl(
    container: string,
    blobPath: string,
    expiresInSeconds: number,
    downloadFilename?: string,
  ): Promise<string> {
    const containerClient = this.client.getContainerClient(container);
    const blobClient = containerClient.getBlobClient(blobPath);
    const startsOn = new Date(Date.now() - 60_000);
    const expiresOn = new Date(Date.now() + expiresInSeconds * 1000);
    const contentDisposition = downloadFilename
      ? `attachment; filename="${downloadFilename.replace(/"/g, '')}"`
      : undefined;

    if (this.isConnectionString && this.client.credential instanceof StorageSharedKeyCredential) {
      const sas = generateBlobSASQueryParameters(
        {
          containerName: container,
          blobName: blobPath,
          permissions: BlobSASPermissions.parse('r'),
          startsOn,
          expiresOn,
          protocol: SASProtocol.HttpsAndHttp,
          contentDisposition,
        },
        this.client.credential,
      ).toString();
      return `${blobClient.url}?${sas}`;
    }

    const userDelegationKey = await this.client.getUserDelegationKey(startsOn, expiresOn);
    const sas = generateBlobSASQueryParameters(
      {
        containerName: container,
        blobName: blobPath,
        permissions: BlobSASPermissions.parse('r'),
        startsOn,
        expiresOn,
        protocol: SASProtocol.Https,
        contentDisposition,
      },
      userDelegationKey,
      this.client.accountName,
    ).toString();

    return `${blobClient.url}?${sas}`;
  }
}
