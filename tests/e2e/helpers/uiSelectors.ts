import type { Locator, Page } from '@playwright/test';

type Scope = Page | Locator;

// --- Mode Tabs ---

export function partijenModeTab(page: Page): Locator {
  return page
    .getByRole('tab', { name: /Partijen \(Los A4\)/i })
    .or(page.getByRole('button', { name: /Partijen \(Los A4\)/i }))
    .or(page.getByTestId('mode-parts'));
}

export function lesboekModeTab(page: Page): Locator {
  return page
    .getByRole('tab', { name: /Lesboek \(Spread \/ Bundel\)/i })
    .or(page.getByRole('button', { name: /Lesboek \(Spread \/ Bundel\)/i }))
    .or(page.getByTestId('mode-book'));
}

// --- Scanner Actions ---

export function scanNuButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Scan nu/i })
    .or(page.getByTestId('scan-now-btn'));
}

export function nieuwePartijButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Nieuwe partij/i })
    .or(page.getByTestId('new-part-btn'));
}

export function autoScanToggle(page: Page): Locator {
  return page
    .getByRole('switch', { name: /Auto-Scan/i })
    .or(page.getByRole('button', { name: /Auto-Scan/i }))
    .or(page.getByTestId('auto-scan-toggle'));
}

export function dimschermButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Dimscherm/i })
    .or(page.getByRole('switch', { name: /Dimscherm/i }))
    .or(page.getByTestId('dim-screen-btn'));
}

export function instellingenButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Instellingen/i })
    .or(page.getByTestId('settings-btn'));
}

export function controlerenButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Controleren/i })
    .or(page.getByTestId('review-btn'));
}

export function terugNaarScannenButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Terug naar scannen|Scannen/i })
    .or(page.getByTestId('back-to-scanner-btn'));
}

export function sessieVerwijderenButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Sessie verwijderen|Wis sessie|Nieuwe sessie/i })
    .or(page.getByTestId('delete-session-btn'));
}

// --- Camera Lock Controls ---

export function focusLockToggle(scope: Scope): Locator {
  return scope
    .getByRole('switch', { name: /Focus|Scherpstel/i })
    .or(scope.getByRole('button', { name: /Focus|Scherpstel/i }))
    .or(scope.getByTestId('lock-focus'));
}

export function exposureLockToggle(scope: Scope): Locator {
  return scope
    .getByRole('switch', { name: /Belichting/i })
    .or(scope.getByRole('button', { name: /Belichting/i }))
    .or(scope.getByTestId('lock-exposure'));
}

export function whiteBalanceLockToggle(scope: Scope): Locator {
  return scope
    .getByRole('switch', { name: /Witbalans/i })
    .or(scope.getByRole('button', { name: /Witbalans/i }))
    .or(scope.getByTestId('lock-wb'));
}

// --- Review Actions ---

export function printZwartWitButton(scope: Scope): Locator {
  return scope
    .getByRole('button', { name: /Print Zwart-Wit/i })
    .or(scope.getByTestId('color-bw-btn'));
}

export function grijswaardenButton(scope: Scope): Locator {
  return scope
    .getByRole('button', { name: /Grijswaarden/i })
    .or(scope.getByTestId('color-gray-btn'));
}

export function draaien90Button(scope: Scope): Locator {
  return scope
    .getByRole('button', { name: /90° draaien/i })
    .or(scope.getByTestId('rotate-90-btn'));
}

export function hoekenAanpassenButton(scope: Scope): Locator {
  return scope
    .getByRole('button', { name: /Hoeken aanpassen/i })
    .or(scope.getByTestId('adjust-corners-btn'));
}

export function partijSplitsenButton(scope: Scope): Locator {
  return scope
    .getByRole('button', { name: /Partij splitsen vanaf hier/i })
    .or(scope.getByTestId('split-bundle-btn'));
}

export function samenvoegenVorigeButton(scope: Scope): Locator {
  return scope
    .getByRole('button', { name: /Samenvoegen met vorige/i })
    .or(scope.getByTestId('merge-prev-btn'));
}

export function aiHerkenningButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /AI-herkenning/i })
    .or(page.getByTestId('ai-analyze-btn'));
}

export function exporterenButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Exporteren/i })
    .or(page.getByTestId('export-btn'));
}

export function downloadZipButton(page: Page): Locator {
  return page
    .getByRole('button', { name: /Download ZIP/i })
    .or(page.getByTestId('download-zip-btn'));
}

export function individualPdfDownloadButton(scope: Scope): Locator {
  return scope
    .getByRole('button', { name: /Download PDF|PDF downloaden/i })
    .or(scope.getByTestId('download-bundle-pdf-btn'));
}

// --- Overlays, Modals & Containers ---

export function liveVideo(page: Page): Locator {
  return page.locator('video').first();
}

export function quadOverlay(page: Page): Locator {
  return page
    .getByTestId('quad-overlay')
    .or(page.locator('svg[aria-label*="hoek"], svg[data-quad-overlay], polygon[data-quad]'))
    .first();
}

export function bookSeamLine(page: Page): Locator {
  return page
    .getByTestId('book-seam-line')
    .or(page.locator('[data-seam-line], line[stroke-dasharray]'))
    .first();
}

export function dimOverlay(page: Page): Locator {
  return page
    .getByTestId('dim-overlay')
    .or(page.getByRole('region', { name: /Dim-modus|Dimscherm/i }));
}

export function settingsDialog(page: Page): Locator {
  return page
    .getByRole('dialog', { name: /Instellingen/i })
    .or(page.getByTestId('settings-dialog'));
}

export function quadEditorDialog(page: Page): Locator {
  return page
    .getByRole('dialog', { name: /Hoeken aanpassen/i })
    .or(page.getByTestId('quad-editor-dialog'));
}

export function pageCard(page: Page, index: number): Locator {
  return page
    .getByTestId('review-page-card')
    .or(page.locator('[data-page-card]'))
    .nth(index);
}

export function allPageCards(page: Page): Locator {
  return page.getByTestId('review-page-card').or(page.locator('[data-page-card]'));
}

export function bundleGroup(page: Page, index: number): Locator {
  return page
    .getByTestId('export-bundle')
    .or(page.locator('[data-bundle-group]'))
    .nth(index);
}

export function allBundleGroups(page: Page): Locator {
  return page.getByTestId('export-bundle').or(page.locator('[data-bundle-group]'));
}

// --- Settings Dialog Inputs ---

export function geminiApiKeyInput(dialog: Locator): Locator {
  return dialog
    .getByLabel(/Gemini.*API-key|API-sleutel|Gemini/i)
    .or(dialog.getByPlaceholder(/AIza|API-key|sleutel/i))
    .or(dialog.getByTestId('gemini-api-key-input'));
}

export function stabilizationMsInput(dialog: Locator): Locator {
  return dialog
    .getByLabel(/Stabilisatietijd/i)
    .or(dialog.getByTestId('stabilization-ms-input'));
}

export function sensitivityInput(dialog: Locator): Locator {
  return dialog
    .getByLabel(/Gevoeligheid/i)
    .or(dialog.getByTestId('sensitivity-input'));
}

export function settingsSaveButton(dialog: Locator): Locator {
  return dialog
    .getByRole('button', { name: /Opslaan|Bewaren|Sluiten/i })
    .or(dialog.getByTestId('settings-save-btn'));
}

// --- Quad Editor Controls ---

export function quadCornerHandle(dialog: Locator, cornerIndex: number): Locator {
  return dialog
    .getByTestId(`quad-handle-${cornerIndex}`)
    .or(dialog.locator(`[data-corner-index="${cornerIndex}"]`))
    .or(dialog.getByRole('slider').nth(cornerIndex));
}

export function quadConfirmButton(dialog: Locator): Locator {
  return dialog
    .getByRole('button', { name: /Toepassen|Bevestigen|Opslaan/i })
    .or(dialog.getByTestId('quad-confirm-btn'));
}

export function quadCancelButton(dialog: Locator): Locator {
  return dialog
    .getByRole('button', { name: /Annuleren/i })
    .or(dialog.getByTestId('quad-cancel-btn'));
}

// --- Metadata Edit Inputs ---

export function bundleFilenameInput(scope: Scope): Locator {
  return scope
    .getByLabel(/Bestandsnaam|Instrument|Partijnaam/i)
    .or(scope.getByTestId('bundle-filename-input'));
}

export function pageNumberInput(scope: Scope): Locator {
  return scope
    .getByLabel(/Paginanummer/i)
    .or(scope.getByTestId('page-number-input'));
}

export function exerciseTitlesInput(scope: Scope): Locator {
  return scope
    .getByLabel(/Oefeningen|Oefeningtitels|Titels/i)
    .or(scope.getByTestId('exercise-titles-input'));
}

// --- PWA Service Worker Helper ---

export async function waitForServiceWorkerReady(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) {
      throw new Error('Service Worker API unavailable');
    }
    const reg = await navigator.serviceWorker.ready;
    if (!reg.active) {
      throw new Error('Service Worker active registration missing');
    }
  });
  const hasController = await page.evaluate(
    () => navigator.serviceWorker.controller !== null,
  );
  if (!hasController) {
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
  }
}
