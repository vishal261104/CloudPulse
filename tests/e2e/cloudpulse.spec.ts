import { expect, test } from '@playwright/test';

test.describe('CloudPulse End-to-End Flow', () => {
  test('registers user, submits CSV job, receives realtime completion, and inspects queues/workers', async ({
    page,
  }) => {
    const uniqueEmail = `e2e_${Date.now()}@cloudpulse.dev`;

    // 1. Landing -> Register
    await page.goto('/');
    await expect(page.getByText('CloudPulse')).toBeVisible();
    await page.getByRole('link', { name: /Get Started/i }).click();

    await page.locator('#reg-name').fill('E2E Operator');
    await page.locator('#reg-email').fill(uniqueEmail);
    await page.locator('#reg-password').fill('CloudPulse123');
    await page.getByRole('button', { name: /Create account/i }).click();

    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByRole('heading', { name: 'Operations Overview' })).toBeVisible();

    // 2. Navigate to Submit Job & submit an inline CSV_PROCESSING job
    await page.getByRole('link', { name: 'Submit Job' }).first().click();
    await expect(page).toHaveURL(/\/jobs\/new/);

    await page.locator('#job-name').fill('E2E-CSV-Normalization');
    await page.locator('#job-type').selectOption('CSV_PROCESSING');
    await page.locator('#job-priority').selectOption('HIGH');
    await page.getByRole('button', { name: 'Submit Job' }).click();

    // 3. Redirected to Job Details -> wait for local worker completion & output button
    await expect(page).toHaveURL(/\/jobs\/job_/);
    await expect(page.getByText('E2E-CSV-Normalization')).toBeVisible();
    await expect(page.getByText('COMPLETED', { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: /Download Output/i })).toBeVisible();

    // 4. Verify Queues, Workers, and Analytics views load cleanly
    await page.getByRole('link', { name: 'Queues' }).click();
    await expect(page).toHaveURL(/\/queues/);

    await page.getByRole('link', { name: 'Workers' }).click();
    await expect(page).toHaveURL(/\/workers/);

    await page.getByRole('link', { name: 'Analytics' }).click();
    await expect(page).toHaveURL(/\/analytics/);
  });
});
