import { test, expect, type Page } from '@playwright/test';
import {
  CameraHarnessController,
  type HarnessConfig,
} from './helpers/cameraHarness';
import {
  assertZeroBase64Everywhere,
  clearAllBrowserStorage,
  inspectDownloadedPdf,
  inspectDownloadedZip,
  inspectImagePixels,
  inspectIndexedDb,
  installGeminiRouteMock,
  installOfflineNetworkGuard,
  readBlobFromIndexedDb,
} from './helpers/inspectors';
import {
  createAutoScanFrameSequence,
  createPortraitPartSheet,
  createSkewedSheetOnDarkTable,
  createYellowedUnevenBookSpread,
} from './helpers/syntheticFixtures';
import {
  aiHerkenningButton,
  allBundleGroups,
  allPageCards,
  autoScanToggle,
  bundleGroup,
  controlerenButton,
  dimOverlay,
  dimschermButton,
  downloadZipButton,
  draaien90Button,
  exerciseTitlesInput,
  exporterenButton,
  exposureLockToggle,
  focusLockToggle,
  geminiApiKeyInput,
  grijswaardenButton,
  hoekenAanpassenButton,
  individualPdfDownloadButton,
  instellingenButton,
  lesboekModeTab,
  pageCard,
  pageNumberInput,
  partijenModeTab,
  partijSplitsenButton,
  printZwartWitButton,
  quadConfirmButton,
  quadCornerHandle,
  quadEditorDialog,
  samenvoegenVorigeButton,
  scanNuButton,
  sessieVerwijderenButton,
  settingsDialog,
  settingsSaveButton,
  waitForServiceWorkerReady,
  whiteBalanceLockToggle,
} from './helpers/uiSelectors';

function trackRuntimeErrors(page: Page): {
  pageErrors: Error[];
  consoleErrors: string[];
} {
  const pageErrors: Error[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  return { pageErrors, consoleErrors };
}

async function bootFreshApp(
  page: Page,
  config: HarnessConfig = {},
): Promise<CameraHarnessController> {
  const harness = await CameraHarnessController.install(page, config);
  await page.goto('./');
  await clearAllBrowserStorage(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(scanNuButton(page)).toBeVisible();
  return harness;
}

function buildSchemaCompatibleGeminiPayload(
  responseSchema: unknown,
  items: Array<Record<string, unknown>>,
): unknown {
  if (
    responseSchema &&
    typeof responseSchema === 'object' &&
    'properties' in responseSchema
  ) {
    const props = (responseSchema as { properties?: Record<string, unknown> }).properties;
    if (props) {
      for (const [key, def] of Object.entries(props)) {
        if (
          def &&
          typeof def === 'object' &&
          (def as { type?: string }).type?.toUpperCase() === 'ARRAY'
        ) {
          return { [key]: items };
        }
      }
    }
  }
  return items;
}

test.describe('Tier 3 — Pairwise Cross-Feature Combinations', () => {
  test('T3.1: Auto-Scan FSM + HID Divider (b) + Web Audio Tones create 2 separate PARTS bundles', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const seq = await createAutoScanFrameSequence({ seed: 7301 });

    await harness.setPreviewFrame(seq.emptyTable);
    await autoScanToggle(page).click();

    await harness.feedFrame(seq.steadyPage1);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(1);

    const tonesBeforeDivider = (await harness.getAudioTones()).length;
    await page.locator('body').focus();
    await page.keyboard.press('b');

    await expect
      .poll(async () => (await harness.getAudioTones()).length)
      .toBeGreaterThanOrEqual(tonesBeforeDivider + 2);

    const dividerTones = (await harness.getAudioTones()).slice(tonesBeforeDivider);
    expect(dividerTones.filter((t) => t.frequencyHz <= 550).length).toBeGreaterThanOrEqual(
      2,
    );

    await harness.feedFrame(seq.steadyPage2);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(2);

    await controlerenButton(page).click();
    await expect(allBundleGroups(page)).toHaveCount(2);
  });

  test('T3.2: BOOK Spread Split + Dimscherm + Wake Lock Visibility Re-acquire', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await lesboekModeTab(page).click();
    await autoScanToggle(page).click();

    await expect
      .poll(async () => (await harness.getWakeLockStats()).requestCount)
      .toBeGreaterThanOrEqual(1);

    await dimschermButton(page).click();
    await expect(dimOverlay(page)).toBeVisible();

    const spread = await createYellowedUnevenBookSpread({ seed: 7302 });
    await harness.feedFrame(spread);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(1);

    await harness.simulateVisibilityChange('hidden');
    await harness.simulateVisibilityChange('visible');

    await expect
      .poll(async () => (await harness.getWakeLockStats()).requestCount)
      .toBeGreaterThanOrEqual(2);
    expect((await harness.getWakeLockStats()).isCurrentlyHeld).toBe(true);

    await dimOverlay(page).click();
    await expect(dimOverlay(page)).toBeHidden();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);
  });

  test('T3.3: Hoeken aanpassen + 90° draaien + Per-page Grijswaarden override -> Landscape A4 PDF', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const skewedPencil = await createSkewedSheetOnDarkTable({
      seed: 7303,
      skewDeg: 20,
      pencilAnnotations: true,
    });
    await harness.feedFrame(skewedPencil);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    const card = pageCard(page, 0);
    await expect(card).toBeVisible();

    await hoekenAanpassenButton(card).click();
    const dialog = quadEditorDialog(page);
    await expect(dialog).toBeVisible();
    const handle = quadCornerHandle(dialog, 1);
    await expect(handle).toBeVisible();
    const box = await handle.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width / 2 - 10, box!.y + box!.height / 2 + 10);
    await page.mouse.up();
    await quadConfirmButton(dialog).click();
    await expect(dialog).toBeHidden();

    await draaien90Button(card).click();
    await grijswaardenButton(card).click();

    await expect(card).toContainText('3508×2480', { timeout: 30_000 });
    await expect(card).toContainText(/90°\s*·\s*Grijswaarden/, { timeout: 30_000 });
    await expect(grijswaardenButton(card)).toHaveAttribute('aria-pressed', 'true', {
      timeout: 30_000,
    });

    await expect
      .poll(
        async () => {
          const db = await inspectIndexedDb(page);
          const cleanBlobs = db.processedBlobs.filter((b) =>
            b.key.startsWith('clean:'),
          );
          try {
            const imgs = await Promise.all(
              cleanBlobs.map(async (b) => {
                const buf = await readBlobFromIndexedDb(
                  page,
                  'processedBlobs',
                  b.key,
                );
                return inspectImagePixels(buf);
              }),
            );
            return imgs.some(
              (i) => i.width === 3508 && i.height === 2480 && i.midGrayRatio > 0.002,
            );
          } catch (err) {
            if (err instanceof Error && err.message.includes('Missing blob')) {
              return false;
            }
            throw err;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);
    const pdf = Object.values(zip.pdfEntries)[0];
    expect(pdf.pages[0].isExactA4Landscape).toBe(true);
  });

  test('T3.4: PARTS Local Header Bundling + Partij splitsen + Samenvoegen met vorige + Download ZIP', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const sheets = [
      await createPortraitPartSheet({ seed: 7310, title: 'STUK A', pageNumber: '1', isContinuation: false }),
      await createPortraitPartSheet({ seed: 7311, pageNumber: '2', isContinuation: true }),
      await createPortraitPartSheet({ seed: 7312, title: 'STUK B', pageNumber: '1', isContinuation: false }),
      await createPortraitPartSheet({ seed: 7313, title: 'STUK C', pageNumber: '1', isContinuation: false }),
    ];

    for (const s of sheets) {
      await harness.feedFrame(s);
      await scanNuButton(page).click();
    }

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(4);
    await expect(allBundleGroups(page)).toHaveCount(3);

    // Split bundle 0 at page 2 -> 4 bundles ([1], [1], [1], [1])
    await partijSplitsenButton(pageCard(page, 1)).click();
    await expect(allBundleGroups(page)).toHaveCount(4);

    // Merge bundle 2 with bundle 1 -> 3 bundles ([1], [2], [1])
    await samenvoegenVorigeButton(bundleGroup(page, 2)).click();
    await expect(allBundleGroups(page)).toHaveCount(3);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);
    expect(zip.entryNames).toHaveLength(3);
    const pageCounts = Object.values(zip.pdfEntries)
      .map((p) => p.pageCount)
      .sort((a, b) => a - b);
    expect(pageCounts).toEqual([1, 1, 2]);
  });

  test('T3.5: Session Reload Recovery + Mid-Session Color Mode Switch + Offline ZIP Export', async ({
    page,
  }) => {
    const guard = await installOfflineNetworkGuard(page);
    const harness = await bootFreshApp(page);

    await harness.feedFrame(await createPortraitPartSheet({ seed: 7320, pageNumber: '1' }));
    await scanNuButton(page).click();
    await harness.feedFrame(await createPortraitPartSheet({ seed: 7321, pageNumber: '2', isContinuation: true }));
    await scanNuButton(page).click();

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        return {
          blobs: db.rawBlobs.length,
          captures: db.sessions[0]?.rawCaptureCount ?? 0,
        };
      })
      .toEqual({ blobs: 2, captures: 2 });
    await expect(controlerenButton(page)).toContainText('(2)');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(2);
    await expect(controlerenButton(page)).toContainText('(2)');

    await grijswaardenButton(page).click();
    await harness.feedFrame(
      await createPortraitPartSheet({
        seed: 7322,
        pageNumber: '3',
        isContinuation: true,
        pencilAnnotations: true,
      }),
    );
    await scanNuButton(page).click();

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        return {
          blobs: db.rawBlobs.length,
          captures: db.sessions[0]?.rawCaptureCount ?? 0,
        };
      })
      .toEqual({ blobs: 3, captures: 3 });
    await expect(controlerenButton(page)).toContainText('(3)');

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(3);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);
    const totalPages = Object.values(zip.pdfEntries).reduce(
      (sum, p) => sum + p.pageCount,
      0,
    );
    expect(totalPages).toBe(3);
    guard.assertZeroExternalRequests();
  });

  test('T3.6: BOOK Manual Edits + Selective AI-herkenning Skip Cache + Merged PDF /Outlines', async ({
    page,
  }) => {
    const geminiMock = await installGeminiRouteMock(page, (call) => ({
      status: 200,
      jsonBody: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify(
                    buildSchemaCompatibleGeminiPayload(call.responseSchema, [
                      {
                        pageIndex: 0,
                        gedruktPaginanummer: '21',
                        hoofdstuk: 'Hoofdstuk 2',
                        oefeningenEnTitels: ['Oefening 21'],
                      },
                      {
                        pageIndex: 1,
                        gedruktPaginanummer: '22',
                        hoofdstuk: 'Hoofdstuk 2',
                        oefeningenEnTitels: ['Oefening 22'],
                      },
                      {
                        pageIndex: 2,
                        gedruktPaginanummer: '23',
                        hoofdstuk: 'Hoofdstuk 2',
                        oefeningenEnTitels: ['Oefening 23'],
                      },
                    ]),
                  ),
                },
              ],
            },
          },
        ],
      },
    }));

    const harness = await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSyBookSkipKey');
    await settingsSaveButton(dialog).click();

    await lesboekModeTab(page).click();
    await harness.feedFrame(
      await createYellowedUnevenBookSpread({
        seed: 7330,
        leftPageNumber: '20',
        rightPageNumber: '21',
      }),
    );
    await scanNuButton(page).click();
    await harness.feedFrame(
      await createYellowedUnevenBookSpread({
        seed: 7331,
        leftPageNumber: '22',
        rightPageNumber: '23',
      }),
    );
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(4);

    // Manually edit page 0 -> must be skipped by AI
    await pageNumberInput(pageCard(page, 0)).fill('20');
    await exerciseTitlesInput(pageCard(page, 0)).fill('Handmatige Intro');

    await aiHerkenningButton(page).click();
    await expect.poll(() => geminiMock.getCalls().length).toBe(1);
    expect(geminiMock.getCalls()[0].strips).toHaveLength(3);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await individualPdfDownloadButton(bundleGroup(page, 0)).click();
    const pdf = await inspectDownloadedPdf(await dlPromise);
    expect(pdf.pageCount).toBe(4);
    expect(pdf.flattenedOutlines.length).toBeGreaterThanOrEqual(4);
    expect(
      pdf.flattenedOutlines.some((o) => o.pageIndex === 0 && /Handmatige Intro|20/.test(o.title)),
    ).toBe(true);
  });

  test('T3.7: Manual Camera Locks + 25° Skewed Yellowed Sheet + Print Zwart-Wit #FFFFFF Purity', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page, { supportsManualLocks: true });
    await focusLockToggle(page).click();
    await exposureLockToggle(page).click();
    await whiteBalanceLockToggle(page).click();

    const skewedYellowed = await createSkewedSheetOnDarkTable({
      seed: 7340,
      skewDeg: 25,
      yellowedAndUneven: true,
    });
    await harness.feedFrame(skewedYellowed);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(2);
    await printZwartWitButton(pageCard(page, 0)).click().catch(() => {});

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        const imgs = await Promise.all(
          db.processedBlobs.map(async (b) => {
            const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
            return inspectImagePixels(buf);
          }),
        );
        const full = imgs.find((i) => i.width === 2480 && i.height === 3508);
        return Boolean(
          full && full.pureWhiteRatio >= 0.8 && full.deepBlackRatio >= 0.01,
        );
      })
      .toBe(true);
  });

  test('T3.8: PWA SW Precache + Offline Network Guard + PARTS then BOOK Session Switch', async ({
    page,
    context,
  }) => {
    const { pageErrors, consoleErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    await waitForServiceWorkerReady(page);

    await context.setOffline(true);
    const guard = await installOfflineNetworkGuard(page);

    // Session 1: PARTS
    await partijenModeTab(page).click();
    await harness.feedFrame(await createPortraitPartSheet({ seed: 7350 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();
    await exporterenButton(page).click();
    const zipDl = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await zipDl);
    expect(zip.entryNames).toHaveLength(1);

    // Start new session in BOOK mode offline
    await sessieVerwijderenButton(page).click();
    const confirmBtn = page.getByRole('button', { name: /Bevestigen|Ja|Verwijderen/i });
    if (await confirmBtn.isVisible({ timeout: 1_000 }).catch(() => false)) {
      await confirmBtn.click();
    }

    await lesboekModeTab(page).click();
    await harness.feedFrame(await createYellowedUnevenBookSpread({ seed: 7351 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await exporterenButton(page).click();
    const pdfDl = page.waitForEvent('download');
    await individualPdfDownloadButton(bundleGroup(page, 0)).click();
    const pdf = await inspectDownloadedPdf(await pdfDl);
    expect(pdf.pageCount).toBe(2);

    await assertZeroBase64Everywhere(page);
    guard.assertZeroExternalRequests();
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
