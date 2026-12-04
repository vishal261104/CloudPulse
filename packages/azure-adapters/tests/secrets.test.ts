import { describe, expect, it } from 'vitest';
import {
  AzureKeyVaultSecretsProvider,
  createSecretsProvider,
  EnvSecretsProvider,
} from '../src/index.js';

describe('Secrets Provider Adapters', () => {
  it('reads exact and kebab-to-ENV_SNAKE mapped secrets from EnvSecretsProvider', async () => {
    const provider = new EnvSecretsProvider({
      JWT_ACCESS_SECRET: 'super-secret-value',
      CUSTOM_KEY: 'custom-val',
    });

    expect(await provider.getSecret('jwt-access-secret')).toBe('super-secret-value');
    expect(await provider.getSecret('CUSTOM_KEY')).toBe('custom-val');
    expect(await provider.getSecret('missing-secret')).toBeUndefined();
  });

  it('requires AZURE_KEYVAULT_URI when secretsProvider is keyvault', () => {
    expect(() =>
      createSecretsProvider({ secretsProvider: 'keyvault', keyVaultUri: '' }),
    ).toThrow(/AZURE_KEYVAULT_URI/);

    const kv = createSecretsProvider({
      secretsProvider: 'keyvault',
      keyVaultUri: 'https://cloudpulse-kv.vault.azure.net',
    });
    expect(kv).toBeInstanceOf(AzureKeyVaultSecretsProvider);
  });
});
