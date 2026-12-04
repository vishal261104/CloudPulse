import { DefaultAzureCredential } from '@azure/identity';
import { SecretClient } from '@azure/keyvault-secrets';
import type { ISecretsProvider } from '@cloudpulse/domain';

/**
 * Reads secrets from environment variables (local dev / CI mode).
 * Converts Key Vault kebab-case names (e.g. "jwt-access-secret") to ENV_SNAKE_CASE if needed.
 */
export class EnvSecretsProvider implements ISecretsProvider {
  constructor(private readonly env: Record<string, string | undefined> = process.env) {}

  async getSecret(name: string): Promise<string | undefined> {
    if (this.env[name] !== undefined) {
      return this.env[name];
    }
    const envName = name.replace(/-/g, '_').toUpperCase();
    return this.env[envName];
  }
}

/**
 * Reads production secrets from Azure Key Vault via Managed Identity (DefaultAzureCredential)
 * with an in-memory TTL cache to avoid repeated Key Vault calls.
 */
export class AzureKeyVaultSecretsProvider implements ISecretsProvider {
  private readonly client: SecretClient;
  private readonly cache = new Map<string, { value: string | undefined; expiresAt: number }>();
  private readonly cacheTtlMs: number;

  constructor(options: { vaultUri: string; cacheTtlMs?: number }) {
    if (!options.vaultUri) {
      throw new Error('AZURE_KEYVAULT_URI is required when SECRETS_PROVIDER=keyvault');
    }
    this.client = new SecretClient(options.vaultUri, new DefaultAzureCredential());
    this.cacheTtlMs = options.cacheTtlMs ?? 300_000;
  }

  async getSecret(name: string): Promise<string | undefined> {
    const cached = this.cache.get(name);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    try {
      const secret = await this.client.getSecret(name);
      this.cache.set(name, {
        value: secret.value,
        expiresAt: Date.now() + this.cacheTtlMs,
      });
      return secret.value;
    } catch {
      return undefined;
    }
  }
}
