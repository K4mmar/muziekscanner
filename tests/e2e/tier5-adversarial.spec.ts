import { test, expect, type Page } from '@playwright/test';
import { CameraHarnessController } from './helpers/cameraHarness';
import { clearAllBrowserStorage, inspectIndexedDb } from './helpers/inspectors';
import { createPortraitPartSheet } from './helpers/syntheticFixtures';
import {
  controlerenButton,
  scanNuButton,
  sessieVerwijderenButton,
} from './helpers/uiSelectors';

async function installDeferredCapabilitiesGate(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __resolveCapsGate?: () => void;
    };
    const origImageCapture = (
      window as unknown as {
        ImageCapture?: new (track: MediaStreamTrack) => {
          getPhotoCapabilities: () => Promise<unknown>;
          takePhoto: (settings?: unknown) => Promise<Blob>;
        };
      }
    ).ImageCapture;

    if (!origImageCapture) {
      return;
    }

    const WrappedImageCapture = function (
      this: unknown,
      track: MediaStreamTrack,
    ) {
      const inner = new origImageCapture(track);
      const origGetPhotoCapabilities = inner.getPhotoCapabilities.bind(inner);
      inner.getPhotoCapabilities = async () => {
        if (window.sessionStorage.getItem('tier5_gate_caps') === '1') {
          await new Promise<void>((resolve) => {
            win.__resolveCapsGate = resolve;
          });
        }
        return origGetPhotoCapabilities();
      };
      return inner;
    };

    (
      window as unknown as { ImageCapture: unknown }
    ).ImageCapture = WrappedImageCapture;
  });
}

test.describe('Tier 5 — Adversarial Layout & Mobile Stability (412×915)', () => {
  test('T5.1: 412×915 mobiele weergave heeft 0px layout-shift bij async capabilities/opname #1 en Controleren past binnen viewport', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 412, height: 915 });
    const harness = await CameraHarnessController.install(page, {
      photoWidth: 4000,
      photoHeight: 3000,
      previewWidth: 720,
      previewHeight: 960,
    });
    await installDeferredCapabilitiesGate(page);

    await page.goto('./');
    await clearAllBrowserStorage(page);
    await page.evaluate(() => {
      window.sessionStorage.setItem('tier5_gate_caps', '1');
    });
    await page.reload({ waitUntil: 'domcontentloaded' });

    const scanBtn = scanNuButton(page);
    const reviewBtn = controlerenButton(page);
    await expect(scanBtn).toBeVisible();
    await expect(reviewBtn).toBeVisible();

    // Wait until the gated getPhotoCapabilities promise has been created so we are guaranteed pre-capabilities
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            typeof (window as unknown as { __resolveCapsGate?: unknown })
              .__resolveCapsGate === 'function',
        ),
      )
      .toBe(true);

    const sensorInfo = page.getByTestId('camera-sensor-info');
    await expect(sensorInfo).not.toContainText('4000×3000');

    const metricsBeforeCaps = await page.evaluate(() => {
      const scan = document
        .querySelector('[data-testid="scan-now-btn"]')!
        .getBoundingClientRect();
      const review = document
        .querySelector('[data-testid="review-btn"]')!
        .getBoundingClientRect();
      return {
        scanY: scan.y,
        reviewBottom: review.bottom,
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
      };
    });

    expect(metricsBeforeCaps.scrollHeight).toBeLessThanOrEqual(915);
    expect(metricsBeforeCaps.reviewBottom).toBeLessThanOrEqual(915);

    // Release async capabilities resolution and verify Sensor text renders with 0px shift on scan-now-btn
    await page.evaluate(() => {
      (window as unknown as { __resolveCapsGate?: () => void }).__resolveCapsGate?.();
    });
    await expect(sensorInfo).toContainText('Sensor: 4000×3000');

    const metricsAfterCaps = await page.evaluate(() => {
      const scan = document
        .querySelector('[data-testid="scan-now-btn"]')!
        .getBoundingClientRect();
      const review = document
        .querySelector('[data-testid="review-btn"]')!
        .getBoundingClientRect();
      return {
        scanY: scan.y,
        reviewBottom: review.bottom,
        scrollHeight: document.documentElement.scrollHeight,
      };
    });

    expect(Math.abs(metricsAfterCaps.scanY - metricsBeforeCaps.scanY)).toBe(0);
    expect(metricsAfterCaps.scrollHeight).toBeLessThanOrEqual(915);
    expect(metricsAfterCaps.reviewBottom).toBeLessThanOrEqual(915);

    // Trigger capture #1 (which mounts Sessie verwijderen in header) -> scan-now-btn y delta stays 0px
    await harness.feedFrame(
      await createPortraitPartSheet({
        seed: 9501,
        title: 'MARS TEST',
        instrument: '1e Trompet',
        pageNumber: '1',
      }),
    );
    await scanBtn.click();
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(1);
    await expect(sessieVerwijderenButton(page)).toBeVisible();
    await expect(reviewBtn).toContainText('Controleren (1)');

    const metricsAfterCapture = await page.evaluate(() => {
      const scan = document
        .querySelector('[data-testid="scan-now-btn"]')!
        .getBoundingClientRect();
      const review = document
        .querySelector('[data-testid="review-btn"]')!
        .getBoundingClientRect();
      return {
        scanY: scan.y,
        reviewBottom: review.bottom,
        scrollHeight: document.documentElement.scrollHeight,
      };
    });

    expect(Math.abs(metricsAfterCapture.scanY - metricsBeforeCaps.scanY)).toBe(0);
    expect(metricsAfterCapture.scrollHeight).toBeLessThanOrEqual(915);
    expect(metricsAfterCapture.reviewBottom).toBeLessThanOrEqual(915);
  });
});
