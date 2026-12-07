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
  createDegenerateFrames,
  createPortraitPartSheet,
  createSkewedSheetOnDarkTable,
  createYellowedUnevenBookSpread,
} from './helpers/syntheticFixtures';
import {
  aiHerkenningButton,
  allBundleGroups,
  allPageCards,
  autoScanToggle,
  bundleFilenameInput,
  bundleGroup,
  controlerenButton,
  dimOverlay,
  dimschermButton,
  downloadZipButton,
  draaien90Button,
  exerciseTitlesInput,
  exporterenButton,
  geminiApiKeyInput,
  hoekenAanpassenButton,
  instellingenButton,
  lesboekModeTab,
  nieuwePartijButton,
  pageCard,
  pageNumberInput,
  partijSplitsenButton,
  quadCancelButton,
  quadCornerHandle,
  quadEditorDialog,
  samenvoegenVorigeButton,
  scanNuButton,
  sessieVerwijderenButton,
  settingsDialog,
  settingsSaveButton,
  stabilizationMsInput,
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

test.describe('Tier 2 — Boundary, Corner & Negative Tests (R1–R6)', () => {
  // =========================================================================
  // R1 Boundaries
  // =========================================================================

  test('T2-R1.1: Empty session guard prevents reviewing or exporting with 0 captures', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    await bootFreshApp(page);

    const reviewBtn = controlerenButton(page);
    if (await reviewBtn.isDisabled()) {
      await expect(reviewBtn).toBeDisabled();
    } else {
      await reviewBtn.click();
      await expect(page.getByText(/geen opnames|minstens|leeg|scan eerst/i)).toBeVisible();
    }
    expect(pageErrors).toEqual([]);
  });

  test('T2-R1.2: Rapid burst of 8 consecutive "Scan nu" clicks writes all 8 unique rawBlobs without race overwrites', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    const frames = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        createPortraitPartSheet({ seed: 1200 + idx, pageNumber: String(idx + 1) }),
      ),
    );
    await harness.setPreviewFrame(frames[0]);
    await harness.enqueuePhotos(frames);

    for (let i = 0; i < 8; i += 1) {
      await scanNuButton(page).click();
    }

    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 15_000,
      })
      .toBe(8);

    const db = await inspectIndexedDb(page);
    const uniqueKeys = new Set(db.rawBlobs.map((b) => b.key));
    expect(uniqueKeys.size).toBe(8);
    expect(pageErrors).toEqual([]);
  });

  test('T2-R1.3: Missing/corrupted processedBlobs entry during REVIEW recovery surfaces graceful Dutch fallback without crashing React', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    const sheet = await createPortraitPartSheet({ seed: 1210 });
    await harness.feedFrame(sheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    // Delete all processedBlobs from MuziekScannerDB while keeping session in REVIEW
    await page.evaluate(async () => {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open('MuziekScannerDB');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['processedBlobs'], 'readwrite');
          tx.objectStore('processedBlobs').clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      });
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('#root')).not.toBeEmpty();
    await expect(
      page.getByText(/opnieuw|herstellen|ontbreekt|fout|verwerken|Scan nu/i).first(),
    ).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('T2-R1.4: Corrupted JSON in localStorage settings falls back safely to defaults (700 ms, BW)', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    await CameraHarnessController.install(page);
    await page.goto('./');
    await clearAllBrowserStorage(page);
    await page.evaluate(() => {
      localStorage.setItem('muziekscanner_settings_v1', '{bad_json_!!!');
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(scanNuButton(page)).toBeVisible();

    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await expect(stabilizationMsInput(dialog)).toHaveValue('700');
    expect(pageErrors).toEqual([]);
  });

  test('T2-R1.5: Deleting active session purges sessions, rawBlobs, processedBlobs from MuziekScannerDB and revokes ObjectURLs', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const sheet = await createPortraitPartSheet({ seed: 1215 });
    await harness.feedFrame(sheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await sessieVerwijderenButton(page).click();
    const confirmBtn = page.getByRole('button', { name: /Bevestigen|Ja|Verwijderen/i });
    if (await confirmBtn.isVisible({ timeout: 1_000 }).catch(() => false)) {
      await confirmBtn.click();
    }

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        return db.rawBlobs.length + db.processedBlobs.length;
      })
      .toBe(0);

    const urlStats = await harness.getObjectUrlStats();
    expect(urlStats.revokedCount).toBeGreaterThan(0);
  });

  // =========================================================================
  // R2 Boundaries
  // =========================================================================

  test('T2-R2.1: Camera permission denied (NotAllowedError) shows clear Dutch camera error instead of blank screen', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    await bootFreshApp(page, { permissionDenied: true });

    await expect(
      page.getByText(/camera.*toegang|toestemming|geweigerd|camera.*niet beschikbaar/i),
    ).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('T2-R2.2: Device lacking manual lock capabilities handles OverconstrainedError gracefully without breaking capture', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page, { supportsManualLocks: false });
    const sheet = await createPortraitPartSheet({ seed: 2202 });
    await harness.feedFrame(sheet);

    const focusToggle = page
      .getByRole('switch', { name: /Focus|Scherpstel/i })
      .or(page.getByRole('button', { name: /Focus|Scherpstel/i }));
    if (await focusToggle.isVisible({ timeout: 1_000 }).catch(() => false)) {
      if (await focusToggle.isEnabled()) {
        await focusToggle.click();
      }
    }

    await scanNuButton(page).click();
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(1);
    expect(pageErrors).toEqual([]);
  });

  test('T2-R2.3: Single ImageCapture.takePhoto() failure surfaces Dutch alert and preserves session for next capture', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    const sheet = await createPortraitPartSheet({ seed: 2203 });
    await harness.feedFrame(sheet);
    await harness.armNextTakePhotoError('NotReadableError', 'Sensor busy');

    await scanNuButton(page).click();
    await expect(
      page.getByText(/opname mislukt|opnieuw|camera.*fout|mislukt/i).first(),
    ).toBeVisible();
    expect((await inspectIndexedDb(page)).rawBlobs.length).toBe(0);

    await harness.enqueuePhoto(sheet);
    await scanNuButton(page).click();
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(1);
    expect(pageErrors).toEqual([]);
  });

  test('T2-R2.4: Typing HID keys (b, ., Space, Enter) inside an <input> must NOT trigger scan or divider', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();

    const apiInput = geminiApiKeyInput(dialog);
    await apiInput.click();
    await apiInput.pressSequentially('b.B ', { delay: 10 });
    await page.keyboard.press('Enter');

    const camStats = await harness.getCameraStats();
    expect(camStats.takePhotoCalls).toHaveLength(0);
    expect((await inspectIndexedDb(page)).rawBlobs).toHaveLength(0);
  });

  test('T2-R2.5: Auto-Scan rejects hand motion & sub-threshold jitter, and "Nieuwe partij" with 0 captures is a safe no-op', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    const seq = await createAutoScanFrameSequence({ seed: 2205 });

    // Safe no-op divider when 0 captures exist
    const divBtn = nieuwePartijButton(page);
    if (await divBtn.isEnabled().catch(() => false)) {
      await divBtn.click();
    }
    expect((await inspectIndexedDb(page)).rawBlobs).toHaveLength(0);

    await harness.setPreviewFrame(seq.emptyTable);
    await autoScanToggle(page).click();

    // Moving hand frames every ~250ms should prevent stabilization from firing
    for (const handFrame of seq.handOverPaperFrames) {
      await harness.setPreviewFrame(handFrame);
      await assertCaptureCountStableFor(page, 0, 250);
    }

    // Steady page 1 -> captures once
    await harness.feedFrame(seq.steadyPage1);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(1);

    // Sub-threshold jittered page 1 -> must NOT re-trigger
    await harness.setPreviewFrame(seq.jitteredPage1);
    await assertCaptureCountStableFor(page, 1, 1_100);
    expect(pageErrors).toEqual([]);
  });

  // =========================================================================
  // R3 Boundaries
  // =========================================================================

  test('T2-R3.1: Solid black and solid white degenerate frames do not crash CV worker and yield safe fallback output', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    const { solidBlack, solidWhite } = await createDegenerateFrames();

    await harness.feedFrame(solidBlack);
    await scanNuButton(page).click();
    await harness.feedFrame(solidWhite);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(4);
    expect(pageErrors).toEqual([]);
  });

  test('T2-R3.2: Extreme 30° skew + clipped-edge sheet stays clamped in [0.0, 1.0] and produces valid 2480x3508 output', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    const extreme30 = await createSkewedSheetOnDarkTable({
      seed: 3202,
      skewDeg: 30,
    });
    const { clippedEdgeSheet } = await createDegenerateFrames();

    await harness.feedFrame(extreme30);
    await scanNuButton(page).click();
    await harness.feedFrame(clippedEdgeSheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        if (db.processedBlobs.length < 4) return false;
        const imgs = await Promise.all(
          db.processedBlobs.map(async (b) => {
            const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
            return inspectImagePixels(buf);
          }),
        );
        return imgs.filter((i) => i.width === 2480 && i.height === 3508).length >= 2;
      })
      .toBe(true);

    const quadsValid = await page.evaluate(async () => {
      return new Promise<boolean>((resolve, reject) => {
        const req = indexedDB.open('MuziekScannerDB');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['sessions'], 'readonly');
          const r = tx.objectStore('sessions').getAll();
          r.onsuccess = () => {
            db.close();
            const sessions = (r.result ?? []) as Array<{
              rawCaptures?: Array<{
                detectedQuad?: Array<{ x: number; y: number }>;
              }>;
            }>;
            for (const s of sessions) {
              for (const rc of s.rawCaptures ?? []) {
                if (rc.detectedQuad) {
                  for (const pt of rc.detectedQuad) {
                    if (
                      !Number.isFinite(pt.x) ||
                      !Number.isFinite(pt.y) ||
                      pt.x < 0 ||
                      pt.x > 1 ||
                      pt.y < 0 ||
                      pt.y > 1
                    ) {
                      resolve(false);
                      return;
                    }
                  }
                }
              }
            }
            resolve(true);
          };
          r.onerror = () => {
            db.close();
            reject(r.error);
          };
        };
      });
    });
    expect(quadsValid).toBe(true);
    expect(pageErrors).toEqual([]);
  });

  test('T2-R3.3: BOOK mode with off-center seam (seamX = 0.54 near 55% bound) splits accurately into LEFT and RIGHT', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await lesboekModeTab(page).click();

    const offCenterSpread = await createYellowedUnevenBookSpread({
      seed: 3203,
      seamXNormalized: 0.54,
      spineShadowStrength: 0.55,
    });
    await harness.feedFrame(offCenterSpread);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(4);
  });

  test('T2-R3.4: BOOK mode given a portrait single page (width <= height) handles non-spread gracefully without bogus half-cut', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    await lesboekModeTab(page).click();

    const portraitSingle = await createPortraitPartSheet({ seed: 3204 });
    await harness.feedFrame(portraitSingle);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);
    expect(pageErrors).toEqual([]);
  });

  test('T2-R3.5: Four consecutive "90° draaien" clicks (0 -> 90 -> 180 -> 270 -> 0) return page to initial portrait A4 dimensions', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const sheet = await createPortraitPartSheet({ seed: 3205 });
    await harness.feedFrame(sheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    const card = pageCard(page, 0);
    await expect(card).toBeVisible();

    const hasDimensions = async (w: number, h: number): Promise<boolean> => {
      const db = await inspectIndexedDb(page);
      const imgs = await Promise.all(
        db.processedBlobs.map(async (b) => {
          const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
          return inspectImagePixels(buf);
        }),
      );
      return imgs.some((img) => img.width === w && img.height === h);
    };

    await expect.poll(() => hasDimensions(2480, 3508)).toBe(true);

    for (let i = 0; i < 4; i += 1) {
      await draaien90Button(card).click();
      const targetW = i % 2 === 0 ? 3508 : 2480;
      const targetH = i % 2 === 0 ? 2480 : 3508;
      await expect.poll(() => hasDimensions(targetW, targetH)).toBe(true);
    }

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);
    const pdf = Object.values(zip.pdfEntries)[0];
    expect(pdf.pages[0].isExactA4Portrait).toBe(true);
  });

  // =========================================================================
  // R4 Boundaries
  // =========================================================================

  test('T2-R4.1: Clicking "AI-herkenning" without Gemini API key shows Dutch settings prompt and makes 0 network calls', async ({
    page,
  }) => {
    const geminiMock = await installGeminiRouteMock(page, () => ({
      status: 200,
      jsonBody: {},
    }));
    const harness = await bootFreshApp(page);
    await harness.feedFrame(await createPortraitPartSheet({ seed: 4201 }));
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await aiHerkenningButton(page).click();

    await expect(
      page.getByText(/API-key|API-sleutel|Instellingen/i).first(),
    ).toBeVisible();
    expect(geminiMock.getCalls()).toHaveLength(0);
  });

  test('T2-R4.2: Mocked Gemini HTTP 401 / 429 / malformed JSON displays Dutch error and keeps local session intact', async ({
    page,
  }) => {
    let callCounter = 0;
    const geminiMock = await installGeminiRouteMock(page, () => {
      callCounter += 1;
      if (callCounter === 1) {
        return { status: 401, jsonBody: { error: { message: 'API key not valid' } } };
      }
      if (callCounter === 2) {
        return { status: 429, jsonBody: { error: { message: 'Quota exceeded' } } };
      }
      return { status: 200, rawTextBody: 'NOT_VALID_JSON{{{' };
    });

    const harness = await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSyBadKey');
    await settingsSaveButton(dialog).click();

    await harness.feedFrame(await createPortraitPartSheet({ seed: 4202 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await aiHerkenningButton(page).click();
      await expect(
        page.getByText(/fout|mislukt|ongeldig|limiet|API/i).first(),
      ).toBeVisible();
    }

    expect(geminiMock.getCalls()).toHaveLength(3);
    await expect(allPageCards(page)).toHaveCount(1);
  });

  test('T2-R4.3: All pages manually edited -> AI-herkenning shows 0 strips and sends 0 Gemini requests', async ({
    page,
  }) => {
    const geminiMock = await installGeminiRouteMock(page, () => ({
      status: 200,
      jsonBody: {},
    }));

    const harness = await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSySkipTestKey');
    await settingsSaveButton(dialog).click();

    await harness.feedFrame(await createPortraitPartSheet({ seed: 4203 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();

    // Manually edit bundle/page metadata -> marks page manuallyEdited
    await bundleFilenameInput(bundleGroup(page, 0)).fill('Handmatige_Trompet');

    await expect(aiHerkenningButton(page)).toContainText(/0/);
    if (await aiHerkenningButton(page).isEnabled()) {
      await aiHerkenningButton(page).click();
      const settleDeadline = Date.now() + 300;
      await expect
        .poll(
          async () => {
            await inspectIndexedDb(page);
            expect(geminiMock.getCalls()).toHaveLength(0);
            return Date.now() >= settleDeadline;
          },
          { timeout: 5_000, intervals: [100] },
        )
        .toBe(true);
    }
    expect(geminiMock.getCalls()).toHaveLength(0);
  });

  test('T2-R4.4: Path traversal & illegal characters in instrument filename are strictly sanitized in ZIP export', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await harness.feedFrame(await createPortraitPartSheet({ seed: 4204 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();

    await bundleFilenameInput(bundleGroup(page, 0)).fill(
      '../../1e Trompet: (Bb)?*<>|\\',
    );
    await exporterenButton(page).click();

    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);

    expect(zip.hasUnsafePaths).toBe(false);
    expect(zip.entryNames).toHaveLength(1);
    expect(zip.entryNames[0]).not.toContain('..');
    expect(zip.entryNames[0]).not.toMatch(/[<>:"/\\|?*]/);
    expect(zip.entryNames[0].toLowerCase()).toMatch(/\.pdf$/);
  });

  test('T2-R4.5: Export succeeds 100% offline with zero AI calls even when a Gemini API key is configured', async ({
    page,
  }) => {
    const guard = await installOfflineNetworkGuard(page);
    const harness = await bootFreshApp(page);

    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSyShouldNeverBeCalledOnExport');
    await settingsSaveButton(dialog).click();

    await harness.feedFrame(await createPortraitPartSheet({ seed: 4205 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);

    expect(zip.entryNames).toHaveLength(1);
    guard.assertZeroExternalRequests();
  });

  // =========================================================================
  // R5 Boundaries
  // =========================================================================

  test('T2-R5.1: "Samenvoegen met vorige" is unavailable on first bundle and merges 2nd bundle cleanly into 1st', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await harness.feedFrame(await createPortraitPartSheet({ seed: 5201 }));
    await scanNuButton(page).click();
    await nieuwePartijButton(page).click();
    await harness.feedFrame(await createPortraitPartSheet({ seed: 5202 }));
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allBundleGroups(page)).toHaveCount(2);

    const firstMergeBtn = samenvoegenVorigeButton(bundleGroup(page, 0));
    if (await firstMergeBtn.count()) {
      await expect(firstMergeBtn).toBeDisabled();
    }

    await samenvoegenVorigeButton(bundleGroup(page, 1)).click();
    await expect(allBundleGroups(page)).toHaveCount(1);
  });

  test('T2-R5.2: "Partij splitsen vanaf hier" on page 1 of bundle is disabled/no-op, while splitting page 2 of 3 creates [1] and [2, 3]', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    for (let i = 0; i < 3; i += 1) {
      await harness.feedFrame(
        await createPortraitPartSheet({
          seed: 5210 + i,
          pageNumber: String(i + 1),
          isContinuation: i > 0,
        }),
      );
      await scanNuButton(page).click();
    }

    await controlerenButton(page).click();
    await expect(allBundleGroups(page)).toHaveCount(1);
    await expect(allPageCards(page)).toHaveCount(3);

    const firstSplitBtn = partijSplitsenButton(pageCard(page, 0));
    if ((await firstSplitBtn.count()) > 0) {
      if (await firstSplitBtn.isDisabled()) {
        await expect(firstSplitBtn).toBeDisabled();
      } else {
        await firstSplitBtn.click();
        await expect(allBundleGroups(page)).toHaveCount(1);
      }
    }

    await partijSplitsenButton(pageCard(page, 1)).click();
    await expect(allBundleGroups(page)).toHaveCount(2);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);
    const counts = Object.values(zip.pdfEntries)
      .map((p) => p.pageCount)
      .sort((a, b) => a - b);
    expect(counts).toEqual([1, 2]);
  });

  test('T2-R5.3: "Hoeken aanpassen" -> drag corners -> "Annuleren" discards changes and leaves processedBlobs untouched', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await harness.feedFrame(await createPortraitPartSheet({ seed: 5220 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();

    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(2);
    const dbBefore = await inspectIndexedDb(page);

    await hoekenAanpassenButton(pageCard(page, 0)).click();
    const dialog = quadEditorDialog(page);
    await expect(dialog).toBeVisible();

    const handle0 = quadCornerHandle(dialog, 0);
    await expect(handle0).toBeVisible();
    const box = await handle0.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width / 2 + 25, box!.y + box!.height / 2 + 25);
    await page.mouse.up();

    await quadCancelButton(dialog).click();
    await expect(dialog).toBeHidden();

    const dbAfter = await inspectIndexedDb(page);
    expect(dbAfter.processedBlobs).toEqual(dbBefore.processedBlobs);
  });

  test('T2-R5.4: Duplicate instrument names across two separate bundles produce unique non-colliding .pdf names in ZIP', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await harness.feedFrame(await createPortraitPartSheet({ seed: 5230 }));
    await scanNuButton(page).click();
    await nieuwePartijButton(page).click();
    await harness.feedFrame(await createPortraitPartSheet({ seed: 5231 }));
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allBundleGroups(page)).toHaveCount(2);

    await bundleFilenameInput(bundleGroup(page, 0)).fill('Trompet 1');
    await bundleFilenameInput(bundleGroup(page, 1)).fill('Trompet 1');

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);

    expect(zip.entryNames).toHaveLength(2);
    expect(new Set(zip.entryNames).size).toBe(2);
  });

  test('T2-R5.5: BOOK export with empty gedruktPaginanummer and empty oefeningenEnTitels creates valid A4 PDF without outline crash', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    await lesboekModeTab(page).click();
    await harness.feedFrame(await createYellowedUnevenBookSpread({ seed: 5240 }));
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await pageNumberInput(pageCard(page, 0)).fill('');
    await exerciseTitlesInput(pageCard(page, 0)).fill('');
    await pageNumberInput(pageCard(page, 1)).fill('');
    await exerciseTitlesInput(pageCard(page, 1)).fill('');

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await page
      .getByRole('button', { name: /Download PDF|PDF downloaden/i })
      .first()
      .click();
    const pdf = await inspectDownloadedPdf(await dlPromise);

    expect(pdf.hasPdfMagicHeader).toBe(true);
    expect(pdf.pageCount).toBe(2);
    expect(pdf.pages[0].isExactA4Portrait).toBe(true);
    expect(pageErrors).toEqual([]);
  });

  // =========================================================================
  // R6 Boundaries
  // =========================================================================

  test('T2-R6.1: Deep-link navigation under /muziekscanner/?mode=BOOK and unknown subpath resolves via PWA navigateFallback', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    await page.goto('./');
    await waitForServiceWorkerReady(page);

    const resQuery = await page.goto('/muziekscanner/?mode=BOOK');
    expect(resQuery?.status()).toBe(200);
    await expect(scanNuButton(page)).toBeVisible();

    const resSub = await page.goto('/muziekscanner/onbekend-pad');
    expect(resSub?.status()).toBe(200);
    await expect(scanNuButton(page)).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('T2-R6.2: Navigating via subpath /muziekscanner/ keeps all assets & SW scope anchored to /muziekscanner/', async ({
    page,
  }) => {
    await page.goto('/muziekscanner/');
    await waitForServiceWorkerReady(page);

    const scopeInfo = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      return {
        locationPath: window.location.pathname,
        swScope: new URL(reg.scope).pathname,
      };
    });

    expect(scopeInfo.locationPath.startsWith('/muziekscanner/')).toBe(true);
    expect(scopeInfo.swScope).toBe('/muziekscanner/');
  });

  test('T2-R6.3: Clicking "AI-herkenning" while browser is offline shows clean Dutch offline error with zero unhandled rejections', async ({
    page,
    context,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page);
    await waitForServiceWorkerReady(page);

    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSyOfflineTestKey');
    await settingsSaveButton(dialog).click();

    await harness.feedFrame(await createPortraitPartSheet({ seed: 6203 }));
    await scanNuButton(page).click();
    await controlerenButton(page).click();

    await context.setOffline(true);
    await aiHerkenningButton(page).click();

    await expect(
      page.getByText(/offline|verbinding|netwerk|mislukt|fout/i).first(),
    ).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('T2-R6.4: WakeLock API unavailable (navigator.wakeLock undefined) does not break Auto-Scan FSM or Dimscherm', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const harness = await bootFreshApp(page, { supportsWakeLock: false });
    const seq = await createAutoScanFrameSequence({ seed: 6204 });

    await autoScanToggle(page).click();
    await dimschermButton(page).click();
    await expect(dimOverlay(page)).toBeVisible();

    await harness.feedFrame(seq.steadyPage1);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(1);
    expect(pageErrors).toEqual([]);
  });

  test('T2-R6.5: Large 10-page session -> 10 PDFs in ZIP completes offline with zero Base64 and zero broken <img> elements', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const guard = await installOfflineNetworkGuard(page);
    const harness = await bootFreshApp(page);

    for (let i = 0; i < 10; i += 1) {
      const sheet = await createPortraitPartSheet({
        seed: 6250 + i,
        instrument: `Instrument ${i + 1}`,
        partNumber: `Partij ${i + 1}`,
      });
      await harness.feedFrame(sheet);
      await scanNuButton(page).click();
      if (i < 9) {
        await nieuwePartijButton(page).click();
      }
    }

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(10, { timeout: 45_000 });
    await expect(allBundleGroups(page)).toHaveCount(10);

    const brokenImages = await page.locator('img').evaluateAll((imgs) =>
      imgs
        .filter((img) => {
          const el = img as HTMLImageElement;
          return !el.complete || el.naturalWidth === 0;
        })
        .map((img) => img.getAttribute('src') ?? ''),
    );
    expect(brokenImages).toEqual([]);
    await assertZeroBase64Everywhere(page);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zip = await inspectDownloadedZip(await dlPromise);
    expect(zip.entryNames).toHaveLength(10);
    guard.assertZeroExternalRequests();
  });
});
