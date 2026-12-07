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
  createLandscapeMarchBooklet,
  createPortraitPartSheet,
  createSkewedSheetOnDarkTable,
  createYellowedUnevenBookSpread,
} from './helpers/syntheticFixtures';
import {
  aiHerkenningButton,
  allBundleGroups,
  allPageCards,
  autoScanToggle,
  bookSeamLine,
  bundleFilenameInput,
  bundleGroup,
  controlerenButton,
  dimOverlay,
  dimschermButton,
  downloadZipButton,
  exerciseTitlesInput,
  exporterenButton,
  geminiApiKeyInput,
  grijswaardenButton,
  individualPdfDownloadButton,
  instellingenButton,
  lesboekModeTab,
  pageCard,
  pageNumberInput,
  partijenModeTab,
  scanNuButton,
  settingsDialog,
  settingsSaveButton,
  stabilizationMsInput,
  terugNaarScannenButton,
  waitForServiceWorkerReady,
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

async function assertCaptureCountStableFor(
  page: Page,
  expectedCount: number,
  durationMs: number,
): Promise<void> {
  const deadline = Date.now() + durationMs;
  await expect
    .poll(
      async () => {
        const count = (await inspectIndexedDb(page)).rawBlobs.length;
        expect(count).toBe(expectedCount);
        return Date.now() >= deadline;
      },
      { timeout: durationMs + 5_000, intervals: [150] },
    )
    .toBe(true);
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

test.describe('Tier 4 — Full Real-World Application Scenarios', () => {
  test('T4.1: Harmonieorkest marsboekje (landscape) & losse A4 partijen -> 100% offline ZIP + individual PDFs', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const { pageErrors, consoleErrors } = trackRuntimeErrors(page);
    const guard = await installOfflineNetworkGuard(page);
    const harness = await bootFreshApp(page);

    await expect(partijenModeTab(page)).toBeVisible();

    // Part 1: 1e Trompet in Bb (2 pages via Space + Enter, then PageUp divider)
    await harness.feedFrame(
      await createPortraitPartSheet({
        seed: 8401,
        title: 'MARS DER MUZIKANTEN',
        instrument: '1e Trompet in Bb',
        pageNumber: '1',
        skewDeg: 18,
      }),
    );
    await page.locator('body').focus();
    await page.keyboard.press('Space');

    await harness.feedFrame(
      await createPortraitPartSheet({
        seed: 8402,
        pageNumber: '2',
        isContinuation: true,
        skewDeg: 16,
      }),
    );
    await page.keyboard.press('Enter');
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(2);

    const tonesBeforeDiv = (await harness.getAudioTones()).length;
    await page.keyboard.press('PageUp');
    await expect
      .poll(async () => (await harness.getAudioTones()).length)
      .toBeGreaterThanOrEqual(tonesBeforeDiv + 2);

    // Part 2: Klarinet 2 (1 page, then 'b' divider)
    await harness.feedFrame(
      await createPortraitPartSheet({
        seed: 8403,
        title: 'MARS DER MUZIKANTEN',
        instrument: 'Klarinet 2',
        pageNumber: '1',
      }),
    );
    await page.keyboard.press('Space');
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(3);
    await page.keyboard.press('b');

    // Part 3: Landscape March Booklet (Trombone 1, 18° skew)
    await harness.feedFrame(
      await createLandscapeMarchBooklet({
        seed: 8404,
        instrument: 'Trombone 1',
        skewDeg: 18,
      }),
    );
    await page.keyboard.press('Enter');
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(4);

    // Review & verify 3 bundles ([2, 1, 1])
    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(4);
    await expect(allBundleGroups(page)).toHaveCount(3);

    await bundleFilenameInput(bundleGroup(page, 0)).fill('1e_Trompet_in_Bb');
    await bundleFilenameInput(bundleGroup(page, 1)).fill('Klarinet_2');
    await bundleFilenameInput(bundleGroup(page, 2)).fill('Trombone_1_Marsboekje');

    await exporterenButton(page).click();
    const zipPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await zipPromise);

    expect(zip.hasUnsafePaths).toBe(false);
    expect(zip.entryNames).toHaveLength(3);
    const pdfs = Object.entries(zip.pdfEntries);
    const trompetPdf = pdfs.find(([n]) => n.includes('Trompet'))?.[1];
    const klarinetPdf = pdfs.find(([n]) => n.includes('Klarinet'))?.[1];
    const trombonePdf = pdfs.find(([n]) => n.includes('Trombone'))?.[1];

    expect(trompetPdf?.pageCount).toBe(2);
    expect(trompetPdf?.pages[0].isExactA4Portrait).toBe(true);
    expect(klarinetPdf?.pageCount).toBe(1);
    expect(klarinetPdf?.pages[0].isExactA4Portrait).toBe(true);
    expect(trombonePdf?.pageCount).toBe(1);
    expect(trombonePdf?.pages[0].isExactA4Landscape).toBe(true);

    // Individual PDF download
    const singleDlPromise = page.waitForEvent('download');
    await individualPdfDownloadButton(bundleGroup(page, 0)).click();
    const singlePdf = await inspectDownloadedPdf(await singleDlPromise);
    expect(singlePdf.pageCount).toBe(2);

    await assertZeroBase64Everywhere(page);
    guard.assertZeroExternalRequests();
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('T4.2: Gitaar/piano lesboek spreads + per-page potlood grijswaarden + PDF /Outlines', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);

    await lesboekModeTab(page).click();
    await expect(bookSeamLine(page)).toBeVisible();

    await harness.feedFrame(
      await createYellowedUnevenBookSpread({
        seed: 8410,
        seamXNormalized: 0.49,
        spineShadowStrength: 0.5,
        leftPageNumber: '12',
        rightPageNumber: '13',
        leftExercises: ['Oefening 14: Arpeggio'],
        rightExercises: ['Oefening 15: Etude'],
        pencilOnRight: true,
      }),
    );
    await scanNuButton(page).click();

    await harness.feedFrame(
      await createYellowedUnevenBookSpread({
        seed: 8411,
        seamXNormalized: 0.51,
        spineShadowStrength: 0.48,
        leftPageNumber: '14',
        rightPageNumber: '15',
        leftExercises: ['Oefening 16: Akkoorden'],
        rightExercises: ['Oefening 17: Finale'],
      }),
    );
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(4);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(8);

    // Toggle ONLY page 2 (index 1, right side with pencil) to Grijswaarden
    await grijswaardenButton(pageCard(page, 1)).click();

    // Edit printed page numbers & exercise titles
    await pageNumberInput(pageCard(page, 0)).fill('12');
    await exerciseTitlesInput(pageCard(page, 0)).fill('Oefening 14: Arpeggio');
    await pageNumberInput(pageCard(page, 1)).fill('13');
    await exerciseTitlesInput(pageCard(page, 1)).fill('Oefening 15: Etude');
    await pageNumberInput(pageCard(page, 2)).fill('14');
    await exerciseTitlesInput(pageCard(page, 2)).fill('Oefening 16: Akkoorden');
    await pageNumberInput(pageCard(page, 3)).fill('15');
    await exerciseTitlesInput(pageCard(page, 3)).fill('Oefening 17: Finale');

    await expect(pageCard(page, 1)).toContainText(/0°\s*·\s*Grijswaarden/, {
      timeout: 30_000,
    });
    await expect(grijswaardenButton(pageCard(page, 1))).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 30_000 },
    );

    await expect
      .poll(
        async () => {
          const db = await inspectIndexedDb(page);
          const cleanBlobs = db.processedBlobs.filter((b) =>
            b.key.startsWith('clean:'),
          );
          try {
            const cleanImgs = (
              await Promise.all(
                cleanBlobs.map(async (b) => {
                  const buf = await readBlobFromIndexedDb(
                    page,
                    'processedBlobs',
                    b.key,
                  );
                  return inspectImagePixels(buf);
                }),
              )
            ).filter((i) => i.width === 2480 && i.height === 3508);
            return (
              cleanImgs.length === 4 &&
              cleanImgs.some((i) => i.pureWhiteRatio >= 0.78) &&
              cleanImgs.some((i) => i.midGrayRatio > 0.002)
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
    await individualPdfDownloadButton(bundleGroup(page, 0)).click();
    const pdf = await inspectDownloadedPdf(await dlPromise);

    expect(pdf.pageCount).toBe(4);
    for (const p of pdf.pages) {
      expect(p.isExactA4Portrait).toBe(true);
    }
    expect(pdf.flattenedOutlines.length).toBeGreaterThanOrEqual(4);
    expect(
      pdf.flattenedOutlines.some(
        (o) => o.pageIndex === 0 && /12|Oefening 14/.test(o.title),
      ),
    ).toBe(true);
    expect(
      pdf.flattenedOutlines.some(
        (o) => o.pageIndex === 3 && /15|Oefening 17/.test(o.title),
      ),
    ).toBe(true);
    expect(pageErrors).toEqual([]);
  });

  test('T4.3: Afgebroken scansessie herstel na browser-herladen zonder dataverlies of Base64', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);

    for (let i = 0; i < 3; i += 1) {
      await harness.feedFrame(
        await createSkewedSheetOnDarkTable({
          seed: 8420 + i,
          skewDeg: 18,
          pageNumber: String(i + 1),
          isContinuation: i === 1,
        }),
      );
      await scanNuButton(page).click();
      if (i === 1) {
        await page.keyboard.press('b');
      }
    }

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(3);
    await expect(allBundleGroups(page)).toHaveCount(2);

    // Hard reload simulating Android Chrome process kill / restart
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(allPageCards(page)).toHaveCount(3);
    await expect(allBundleGroups(page)).toHaveCount(2);

    const db = await inspectIndexedDb(page);
    expect(db.rawBlobs).toHaveLength(3);
    expect(db.processedBlobs.length).toBeGreaterThanOrEqual(6);
    await assertZeroBase64Everywhere(page);

    await bundleFilenameInput(bundleGroup(page, 0)).fill('Herstelde_Partij_1');
    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await individualPdfDownloadButton(bundleGroup(page, 0)).click();
    const pdf = await inspectDownloadedPdf(await dlPromise);
    expect(pdf.pageCount).toBe(2);
    expect(pdf.pages[0].isExactA4Portrait).toBe(true);

    // Leave review -> ObjectURLs revoked
    await terugNaarScannenButton(page).click();
    await expect
      .poll(async () => (await harness.getObjectUrlStats()).revokedCount)
      .toBeGreaterThan(0);
    expect(pageErrors).toEqual([]);
  });

  test('T4.4: 100% offline PWA zonder internet (SW precache + OpenCV WASM worker + A4 PDF)', async ({
    page,
    context,
  }) => {
    const { pageErrors, consoleErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    await waitForServiceWorkerReady(page);

    await context.setOffline(true);
    const guard = await installOfflineNetworkGuard(page);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(scanNuButton(page)).toBeVisible();

    const skewedYellowed = await createSkewedSheetOnDarkTable({
      seed: 8430,
      skewDeg: 24,
      yellowedAndUneven: true,
    });
    await harness.feedFrame(skewedYellowed);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);

    expect(zip.entryNames).toHaveLength(1);
    const pdf = Object.values(zip.pdfEntries)[0];
    expect(pdf.pages[0].isExactA4Portrait).toBe(true);

    guard.assertZeroExternalRequests();
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('T4.5: Hybride optionele gemini-3-flash-preview strookanalyse + 2-pass skip cache -> sanitized ZIP', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const geminiMock = await installGeminiRouteMock(page, (call, idx) => {
      if (idx === 0) {
        return {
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
                            startsNewPart: true,
                            titel: 'Feestmars',
                            instrument: 'Trompet 1',
                            partijNummer: '1',
                            stemming: 'Bb',
                            paginaInPartij: 1,
                          },
                          {
                            pageIndex: 1,
                            startsNewPart: false,
                            titel: 'Feestmars',
                            instrument: 'Trompet 1',
                            partijNummer: '1',
                            stemming: 'Bb',
                            paginaInPartij: 2,
                          },
                          {
                            pageIndex: 2,
                            startsNewPart: true,
                            titel: 'Feestmars',
                            instrument: 'Altsax',
                            partijNummer: '1',
                            stemming: 'Eb',
                            paginaInPartij: 1,
                          },
                        ]),
                      ),
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      return {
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
                          startsNewPart: true,
                          titel: 'Feestmars',
                          instrument: 'Bastuba',
                          partijNummer: '1',
                          stemming: 'Bb',
                          paginaInPartij: 1,
                        },
                      ]),
                    ),
                  },
                ],
              },
            },
          ],
        },
      };
    });

    const harness = await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSyHybridTestKey');
    await settingsSaveButton(dialog).click();

    // Capture 4 initial pages
    const initialSheets = [
      await createPortraitPartSheet({ seed: 8440, pageNumber: '1' }),
      await createPortraitPartSheet({ seed: 8441, pageNumber: '2', isContinuation: true }),
      await createPortraitPartSheet({ seed: 8442, pageNumber: '1' }),
      await createPortraitPartSheet({ seed: 8443, pageNumber: '1' }),
    ];
    for (let i = 0; i < initialSheets.length; i += 1) {
      await harness.feedFrame(initialSheets[i]);
      await scanNuButton(page).click();
      if (i >= 1 && i < 3) {
        await page.keyboard.press('b');
      }
    }

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(4);
    expect(geminiMock.getCalls()).toHaveLength(0);

    // Manually edit 4th page (Hoorn) -> skipped in pass 1
    await bundleFilenameInput(bundleGroup(page, 2)).fill('Hoorn');

    // Pass 1: AI analyzes only the 3 unresolved pages
    await aiHerkenningButton(page).click();
    await expect.poll(() => geminiMock.getCalls().length).toBe(1);
    const pass1 = geminiMock.getCalls()[0];
    expect(pass1.strips).toHaveLength(3);
    expect(pass1.responseMimeType).toBe('application/json');
    expect(pass1.responseSchema).toBeTruthy();
    for (const s of pass1.strips) {
      expect(s.aspectRatio).toBeGreaterThan(2.0);
      expect(s.widthPx).toBeLessThanOrEqual(1_200);
    }

    // Add 1 more page (Bastuba)
    await terugNaarScannenButton(page).click();
    await page.keyboard.press('b');
    await harness.feedFrame(
      await createPortraitPartSheet({ seed: 8444, pageNumber: '1' }),
    );
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(5);

    // Pass 2: AI announces 1 strip and sends ONLY the new 5th page
    await expect(aiHerkenningButton(page)).toContainText(/1/);
    await aiHerkenningButton(page).click();
    await expect.poll(() => geminiMock.getCalls().length).toBe(2);
    expect(geminiMock.getCalls()[1].strips).toHaveLength(1);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);

    expect(zip.hasUnsafePaths).toBe(false);
    expect(zip.entryNames).toHaveLength(4);
    const joinedNames = zip.entryNames.join(' ');
    expect(joinedNames).toMatch(/Trompet/i);
    expect(joinedNames).toMatch(/Altsax/i);
    expect(joinedNames).toMatch(/Hoorn/i);
    expect(joinedNames).toMatch(/Bastuba/i);
  });

  test('T4.6: Handsfree statief-sessie met Auto-Scan FSM (0.7s), Dimscherm & Wake Lock', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    const seq = await createAutoScanFrameSequence({ seed: 8450 });

    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await stabilizationMsInput(dialog).fill('700');
    await settingsSaveButton(dialog).click();

    await harness.setPreviewFrame(seq.emptyTable);
    await autoScanToggle(page).click();
    await dimschermButton(page).click();
    await expect(dimOverlay(page)).toBeVisible();

    await expect
      .poll(async () => (await harness.getWakeLockStats()).isCurrentlyHeld)
      .toBe(true);

    // Visibility toggle hidden -> visible re-acquires WakeLock
    await harness.simulateVisibilityChange('hidden');
    await harness.simulateVisibilityChange('visible');
    await expect
      .poll(async () => (await harness.getWakeLockStats()).requestCount)
      .toBeGreaterThanOrEqual(2);

    // Hand moving over page -> 0 captures
    for (const hand of seq.handOverPaperFrames) {
      await harness.setPreviewFrame(hand);
      await assertCaptureCountStableFor(page, 0, 250);
    }

    // Steady page 1 -> 1st capture
    await harness.feedFrame(seq.steadyPage1);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(1);

    // Sub-threshold jitter -> stays locked at 1 capture
    await harness.setPreviewFrame(seq.jitteredPage1);
    await assertCaptureCountStableFor(page, 1, 1_100);

    // Steady page 2 -> 2nd capture
    await harness.feedFrame(seq.steadyPage2);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(2);

    const tones = await harness.getAudioTones();
    expect(tones.filter((t) => t.frequencyHz >= 700).length).toBeGreaterThanOrEqual(2);

    await dimOverlay(page).click();
    await expect(dimOverlay(page)).toBeHidden();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);
    const totalPages = Object.values(zip.pdfEntries).reduce(
      (sum, p) => sum + p.pageCount,
      0,
    );
    expect(totalPages).toBe(2);
    expect(pageErrors).toEqual([]);
  });
});
