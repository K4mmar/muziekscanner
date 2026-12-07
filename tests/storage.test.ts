import { act, renderHook, waitFor } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MuziekScannerDB,
  containsBase64,
  createManagedObjectUrl,
  deleteSessionWithBlobs,
  getActiveObjectUrlCount,
  getLatestRecoverableSession,
  getProcessedBlob,
  getProcessedBlobRecord,
  getRawBlob,
  getRawBlobRecord,
  getSession,
  putProcessedBlob,
  putRawBlob,
  revokeAllObjectUrls,
  saveSession,
  setDefaultDb,
  withObjectUrl,
} from '../src/db/storage';
import {
  DEFAULT_APP_SETTINGS,
  GEMINI_API_KEY_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  SessionProvider,
  createNewSession,
  loadSettings,
  saveSettings,
  useBlobObjectUrl,
  useSessionStore,
} from '../src/store/sessionStore';
import type { ScanSession } from '../src/types/scanner';

function createSyntheticBlob(bytes: number[], mimeType: string): Blob {
  return new Blob([new Uint8Array(bytes)], { type: mimeType });
}

describe('M1 Storage, ObjectURL Lifecycle, Session Store & Settings', () => {
  let idb: IDBFactory;
  let db: MuziekScannerDB;

  beforeEach(() => {
    idb = new IDBFactory();
    db = new MuziekScannerDB('test-muziekscanner', {
      indexedDB: idb,
      IDBKeyRange,
    });
    setDefaultDb(db);
    localStorage.clear();
  });

  afterEach(async () => {
    revokeAllObjectUrls();
    setDefaultDb(null);
    await db.close();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  function createWrapper(targetDb: MuziekScannerDB) {
    return function Wrapper({ children }: { children: ReactNode }) {
      return createElement(SessionProvider, { db: targetDb, children });
    };
  }

  describe('Dexie stores & Blob persistence', () => {
    it('maakt de vereiste stores sessions, rawBlobs en processedBlobs aan', () => {
      const tableNames = db.tables.map((table) => table.name).sort();
      expect(tableNames).toEqual(['processedBlobs', 'rawBlobs', 'sessions']);
    });

    it('slaat ruwe en opgeschoonde Blobs binair exact op in rawBlobs en processedBlobs', async () => {
      const rawBytes = [0xff, 0xd8, 0xff, 0xe0, 10, 20, 30, 40];
      const procBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 99];

      const rawBlob = createSyntheticBlob(rawBytes, 'image/jpeg');
      const procBlob = createSyntheticBlob(procBytes, 'image/png');

      await putRawBlob(
        {
          key: 'raw:s1:c1',
          sessionId: 's1',
          blob: rawBlob,
          createdAt: 1000,
        },
        db,
      );
      await putProcessedBlob(
        {
          key: 'proc:s1:p1',
          sessionId: 's1',
          blob: procBlob,
          createdAt: 1001,
        },
        db,
      );

      const fetchedRaw = await getRawBlob('raw:s1:c1', db);
      const fetchedRawRec = await getRawBlobRecord('raw:s1:c1', db);
      const fetchedProc = await getProcessedBlob('proc:s1:p1', db);
      const fetchedProcRec = await getProcessedBlobRecord('proc:s1:p1', db);

      expect(fetchedRaw).toBeInstanceOf(Blob);
      expect(fetchedProc).toBeInstanceOf(Blob);
      expect(fetchedRawRec?.mimeType).toBe('image/jpeg');
      expect(fetchedProcRec?.mimeType).toBe('image/png');

      expect(Array.from(new Uint8Array(await fetchedRaw!.arrayBuffer()))).toEqual(
        rawBytes,
      );
      expect(Array.from(new Uint8Array(await fetchedProc!.arrayBuffer()))).toEqual(
        procBytes,
      );
    });
  });

  describe('Zero Base64 guards', () => {
    it('blokkeert data-URLs en lange Base64 payloads in saveSession', async () => {
      const baseSession = createNewSession('PARTS', 'BW', 'Geldige sessie');
      expect(containsBase64(baseSession)).toBe(false);

      const withDataUrl: ScanSession = {
        ...baseSession,
        name: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
      };
      await expect(saveSession(withDataUrl, db)).rejects.toThrow(/Base64/i);

      const longBase64 = 'A'.repeat(280) + '==';
      const withLongBase64InMeta: ScanSession = {
        ...baseSession,
        partMetadata: {
          p1: {
            pageId: 'p1',
            startsNewPart: true,
            titel: longBase64,
            instrument: 'Trompet',
            partijNummer: '1',
            stemming: 'Bes',
            paginaInPartij: 1,
          },
        },
      };
      await expect(saveSession(withLongBase64InMeta, db)).rejects.toThrow(
        /Base64/i,
      );

      const withDataUrlInBook: ScanSession = {
        ...baseSession,
        bookMetadata: {
          b1: {
            pageId: 'b1',
            gedruktPaginanummer: '12',
            hoofdstuk: 'Hoofdstuk 1',
            oefeningenEnTitels: ['data:image/png;base64,iVBORw0KGgo='],
          },
        },
      };
      await expect(saveSession(withDataUrlInBook, db)).rejects.toThrow(
        /Base64/i,
      );

      const withDataUrlInBundle: ScanSession = {
        ...baseSession,
        bundles: [
          {
            id: 'bun1',
            mode: 'PARTS',
            filename: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
            pageIds: [],
            bookmarks: [],
          },
        ],
      };
      await expect(saveSession(withDataUrlInBundle, db)).rejects.toThrow(
        /Base64/i,
      );
    });

    it('blokkeert Base64-strings in putRawBlob, putProcessedBlob en addRawCapture', async () => {
      await expect(
        putRawBlob(
          {
            key: 'raw:bad',
            sessionId: 's1',
            blob: 'data:image/jpeg;base64,/9j/4AAQ' as unknown as Blob,
          },
          db,
        ),
      ).rejects.toThrow(/Blob/i);

      await expect(
        putProcessedBlob(
          {
            key: 'proc:bad',
            sessionId: 's1',
            blob: 'data:image/png;base64,iVBORw0KGgo=' as unknown as Blob,
          },
          db,
        ),
      ).rejects.toThrow(/Blob/i);

      const { result } = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(db),
      });
      await waitFor(() => expect(result.current.isHydrated).toBe(true));

      await expect(
        result.current.addRawCapture({
          blob: 'data:image/jpeg;base64,/9j/4AAQ' as unknown as Blob,
        }),
      ).rejects.toThrow(/Blob/i);
    });
  });

  describe('ObjectURL lifecycle helpers & useBlobObjectUrl hook', () => {
    it('beheert createManagedObjectUrl idempotent en geeft alles vrij bij revoke', () => {
      const createSpy = vi.spyOn(URL, 'createObjectURL');
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');

      const blob = createSyntheticBlob([1, 2, 3, 4], 'image/jpeg');
      const managed = createManagedObjectUrl(blob);

      expect(managed.url.startsWith('blob:')).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(getActiveObjectUrlCount()).toBe(1);

      managed.revoke();
      managed.revoke();

      expect(revokeSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith(managed.url);
      expect(getActiveObjectUrlCount()).toBe(0);
    });

    it('geeft ObjectURL altijd vrij in withObjectUrl (normaal en bij fout)', async () => {
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
      const blob = createSyntheticBlob([5, 6, 7], 'image/png');
      await putProcessedBlob(
        { key: 'proc:test:1', sessionId: 's1', blob },
        db,
      );

      let capturedUrl = '';
      const value = await withObjectUrl(
        'proc:test:1',
        'processed',
        (url) => {
          capturedUrl = url;
          expect(getActiveObjectUrlCount()).toBe(1);
          return 'ok';
        },
        db,
      );
      expect(value).toBe('ok');
      expect(revokeSpy).toHaveBeenCalledWith(capturedUrl);
      expect(getActiveObjectUrlCount()).toBe(0);

      await expect(
        withObjectUrl(
          'proc:test:1',
          'processed',
          () => {
            expect(getActiveObjectUrlCount()).toBe(1);
            throw new Error('Verwerkingsfout');
          },
          db,
        ),
      ).rejects.toThrow('Verwerkingsfout');

      expect(revokeSpy).toHaveBeenCalledTimes(2);
      expect(getActiveObjectUrlCount()).toBe(0);
    });

    it('revokeAllObjectUrls ruimt meerdere actieve ObjectURLs tegelijk op', () => {
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');

      const u1 = createManagedObjectUrl(
        createSyntheticBlob([1], 'image/jpeg'),
      );
      const u2 = createManagedObjectUrl(
        createSyntheticBlob([2], 'image/jpeg'),
      );
      const u3 = createManagedObjectUrl(
        createSyntheticBlob([3], 'image/jpeg'),
      );
      expect(getActiveObjectUrlCount()).toBe(3);

      const revokedCount = revokeAllObjectUrls();
      expect(revokedCount).toBe(3);
      expect(getActiveObjectUrlCount()).toBe(0);
      expect(revokeSpy).toHaveBeenCalledTimes(3);
      expect(revokeSpy).toHaveBeenCalledWith(u1.url);
      expect(revokeSpy).toHaveBeenCalledWith(u2.url);
      expect(revokeSpy).toHaveBeenCalledWith(u3.url);
    });

    it('useBlobObjectUrl geeft vorige ObjectURL vrij bij sleutelwissel en unmount', async () => {
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');

      await putRawBlob(
        {
          key: 'k1',
          sessionId: 's1',
          blob: createSyntheticBlob([11, 22, 33], 'image/jpeg'),
        },
        db,
      );
      await putRawBlob(
        {
          key: 'k2',
          sessionId: 's1',
          blob: createSyntheticBlob([44, 55, 66], 'image/jpeg'),
        },
        db,
      );

      const { result, rerender, unmount } = renderHook(
        ({ blobKey }: { blobKey: string | null }) =>
          useBlobObjectUrl(blobKey, 'raw', db),
        {
          initialProps: { blobKey: 'k1' as string | null },
          wrapper: createWrapper(db),
        },
      );

      await waitFor(() => expect(result.current).toMatch(/^blob:/));
      const url1 = result.current!;
      expect(getActiveObjectUrlCount()).toBe(1);

      rerender({ blobKey: 'k2' });

      await waitFor(() => {
        expect(result.current).toMatch(/^blob:/);
        expect(result.current).not.toBe(url1);
      });
      const url2 = result.current!;
      expect(revokeSpy).toHaveBeenCalledWith(url1);
      expect(getActiveObjectUrlCount()).toBe(1);

      unmount();
      expect(revokeSpy).toHaveBeenCalledWith(url2);
      expect(getActiveObjectUrlCount()).toBe(0);
    });

    it('useBlobObjectUrl lekt geen ObjectURL als component unmount tijdens asynchrone fetch', async () => {
      const createSpy = vi.spyOn(URL, 'createObjectURL');

      let resolveFetch!: (blob: Blob | undefined) => void;
      vi.spyOn(db.rawBlobs, 'get').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFetch = (b) =>
              resolve(
                b
                  ? {
                      key: 'k-slow',
                      sessionId: 's1',
                      mimeType: 'image/jpeg',
                      blob: b,
                      createdAt: 1,
                    }
                  : undefined,
              );
          }) as ReturnType<typeof db.rawBlobs.get>,
      );

      const { unmount } = renderHook(() => useBlobObjectUrl('k-slow', 'raw', db), {
        wrapper: createWrapper(db),
      });

      unmount();

      await act(async () => {
        resolveFetch(createSyntheticBlob([7, 8, 9], 'image/jpeg'));
        await Promise.resolve();
      });

      expect(createSpy).not.toHaveBeenCalled();
      expect(getActiveObjectUrlCount()).toBe(0);
    });
  });

  describe('Session Store, snelle opnames & herstel na herladen', () => {
    it('verwerkt snelle opeenvolgende opnames zonder dataverlies, bewaart dividers en herstelt na herstart', async () => {
      const hook1 = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(db),
      });
      await waitFor(() => expect(hook1.result.current.isHydrated).toBe(true));
      expect(hook1.result.current.activeSession).toBeNull();
      expect(hook1.result.current.wasRecovered).toBe(false);

      await act(async () => {
        await hook1.result.current.startNewSession('PARTS', 'Marsboekje Avond');
      });

      const payload1 = [1, 2, 3, 4];
      const payload2 = [5, 6, 7, 8];
      const payload3 = [9, 10, 11, 12];

      let c1Id = '';
      let c2Id = '';
      let c3Id = '';

      // Snelle gelijktijdige opnames zonder hoofdthread CV/AI
      await act(async () => {
        const [c1, c2, c3] = await Promise.all([
          hook1.result.current.addRawCapture({
            blob: createSyntheticBlob(payload1, 'image/jpeg'),
          }),
          hook1.result.current.addRawCapture({
            blob: createSyntheticBlob(payload2, 'image/jpeg'),
          }),
          hook1.result.current.addRawCapture({
            blob: createSyntheticBlob(payload3, 'image/jpeg'),
          }),
        ]);
        c1Id = c1.id;
        c2Id = c2.id;
        c3Id = c3.id;
      });

      await act(async () => {
        await hook1.result.current.setManualDividerAfter(c1Id, true);
        await hook1.result.current.markLastCaptureDivider(true);
        await hook1.result.current.setSessionStatus('REVIEW');
        await hook1.result.current.updateSession((current) => ({
          ...current,
          processedPages: [
            {
              id: 'page-1',
              sessionId: current.id,
              rawCaptureId: c1Id,
              sequenceIndex: 0,
              spreadSide: 'SINGLE',
              cleanBlobKey: 'proc:clean:1',
              thumbBlobKey: 'proc:thumb:1',
              widthPx: 2480,
              heightPx: 3508,
              rotationDeg: 0,
              colorMode: 'BW',
            },
          ],
          partMetadata: {
            'page-1': {
              pageId: 'page-1',
              startsNewPart: true,
              titel: 'Wilhelmus',
              instrument: 'Klarinet',
              partijNummer: '1',
              stemming: 'Bes',
              paginaInPartij: 1,
            },
          },
          bundles: [
            {
              id: 'bundle-1',
              mode: 'PARTS',
              filename: 'Klarinet_1_Bes.pdf',
              pageIds: ['page-1'],
              bookmarks: [{ title: 'Wilhelmus', pageIndexInBundle: 0 }],
            },
          ],
        }));
      });

      const activeBeforeReload = hook1.result.current.activeSession!;
      expect(activeBeforeReload.rawCaptures).toHaveLength(3);
      expect(activeBeforeReload.rawCaptureIds).toEqual([c1Id, c2Id, c3Id]);
      expect(activeBeforeReload.rawCaptures[0].manualDividerAfter).toBe(true);
      expect(activeBeforeReload.rawCaptures[1].manualDividerAfter).toBe(false);
      expect(activeBeforeReload.rawCaptures[2].manualDividerAfter).toBe(true);
      expect(containsBase64(activeBeforeReload)).toBe(false);

      // Simuleer sluiten en herladen van Chrome / de app
      hook1.unmount();
      await db.close();

      const dbReloaded = new MuziekScannerDB('test-muziekscanner', {
        indexedDB: idb,
        IDBKeyRange,
      });
      setDefaultDb(dbReloaded);

      const hook2 = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(dbReloaded),
      });

      await waitFor(() => expect(hook2.result.current.isHydrated).toBe(true));
      expect(hook2.result.current.wasRecovered).toBe(true);

      const recovered = hook2.result.current.activeSession!;
      expect(recovered.id).toBe(activeBeforeReload.id);
      expect(recovered.name).toBe('Marsboekje Avond');
      expect(recovered.status).toBe('REVIEW');
      expect(recovered.rawCaptures).toHaveLength(3);
      expect(recovered.rawCaptureIds).toEqual([c1Id, c2Id, c3Id]);
      expect(recovered.rawCaptures[0].manualDividerAfter).toBe(true);
      expect(recovered.rawCaptures[2].manualDividerAfter).toBe(true);
      expect(recovered.processedPages).toHaveLength(1);
      expect(recovered.partMetadata['page-1']?.instrument).toBe('Klarinet');
      expect(recovered.bundles[0]?.filename).toBe('Klarinet_1_Bes.pdf');

      const blob2 = await getRawBlob(
        recovered.rawCaptures[1].rawBlobKey,
        dbReloaded,
      );
      expect(Array.from(new Uint8Array(await blob2!.arrayBuffer()))).toEqual(
        payload2,
      );

      hook2.unmount();
      await dbReloaded.close();
    });

    it('herstelt EXPORTED sessies niet automatisch', async () => {
      const exported = createNewSession('BOOK', 'BW', 'Afgerond Boek');
      exported.status = 'EXPORTED';
      exported.updatedAt = 5000;
      await saveSession(exported, db);

      expect(await getLatestRecoverableSession(db)).toBeUndefined();

      const { result, unmount } = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(db),
      });
      await waitFor(() => expect(result.current.isHydrated).toBe(true));

      expect(result.current.activeSession).toBeNull();
      expect(result.current.wasRecovered).toBe(false);
      unmount();
    });

    it('deleteSessionWithBlobs verwijdert uitsluitend de doelsessie en bijbehorende Blobs', async () => {
      const s1 = createNewSession('PARTS', 'BW', 'Sessie 1');
      const s2 = createNewSession('BOOK', 'GRAYSCALE', 'Sessie 2');

      await saveSession(s1, db);
      await saveSession(s2, db);

      await putRawBlob(
        {
          key: 'raw:s1:1',
          sessionId: s1.id,
          blob: createSyntheticBlob([1, 2], 'image/jpeg'),
        },
        db,
      );
      await putProcessedBlob(
        {
          key: 'proc:s1:1',
          sessionId: s1.id,
          blob: createSyntheticBlob([3, 4], 'image/png'),
        },
        db,
      );

      await putRawBlob(
        {
          key: 'raw:s2:1',
          sessionId: s2.id,
          blob: createSyntheticBlob([5, 6], 'image/jpeg'),
        },
        db,
      );
      await putProcessedBlob(
        {
          key: 'proc:s2:1',
          sessionId: s2.id,
          blob: createSyntheticBlob([7, 8], 'image/png'),
        },
        db,
      );

      await deleteSessionWithBlobs(s1.id, db);

      expect(await getSession(s1.id, db)).toBeUndefined();
      expect(await getRawBlob('raw:s1:1', db)).toBeUndefined();
      expect(await getProcessedBlob('proc:s1:1', db)).toBeUndefined();

      expect(await getSession(s2.id, db)).toBeDefined();
      expect(await getRawBlob('raw:s2:1', db)).toBeDefined();
      expect(await getProcessedBlob('proc:s2:1', db)).toBeDefined();
    });

    it('vertraagde sessieherstel overschrijft geen actieve sessie na startNewSession en addRawCapture (Probe 1d)', async () => {
      const oldSession = createNewSession('PARTS', 'BW', 'Oude Sessie');
      oldSession.updatedAt = 1000;
      await saveSession(oldSession, db);

      let resolveDelayedRecover!: (value: ScanSession | undefined) => void;
      const delayedRecoverPromise = new Promise<ScanSession | undefined>(
        (resolve) => {
          resolveDelayedRecover = resolve;
        },
      );

      const originalOrderBy = db.sessions.orderBy.bind(db.sessions);
      vi.spyOn(db.sessions, 'orderBy').mockImplementation((index) => {
        const collection = originalOrderBy(index);
        const origReverse = collection.reverse.bind(collection);
        collection.reverse = () => {
          const reversed = origReverse();
          const origFilter = reversed.filter.bind(reversed);
          reversed.filter = (fn: (item: ScanSession) => boolean) => {
            const filtered = origFilter(fn);
            const origFirst = filtered.first.bind(filtered);
            filtered.first = (async () => {
              const found = await origFirst();
              await delayedRecoverPromise;
              return found;
            }) as unknown as typeof filtered.first;
            return filtered;
          };
          return reversed;
        };
        return collection;
      });

      const { result, unmount } = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(db),
      });

      expect(result.current.isHydrated).toBe(false);

      let createdSessionId = '';
      await act(async () => {
        const created = await result.current.startNewSession(
          'BOOK',
          'Nieuwe Sessie',
        );
        createdSessionId = created.id;
        await result.current.addRawCapture({
          blob: createSyntheticBlob([10, 20, 30], 'image/jpeg'),
        });
      });

      expect(result.current.activeSession?.id).toBe(createdSessionId);
      expect(result.current.activeSession?.rawCaptures).toHaveLength(1);

      await act(async () => {
        resolveDelayedRecover(oldSession);
        await Promise.resolve();
      });

      await waitFor(() => expect(result.current.isHydrated).toBe(true));

      expect(result.current.activeSession?.id).toBe(createdSessionId);
      expect(result.current.activeSession?.name).toBe('Nieuwe Sessie');
      expect(result.current.activeSession?.rawCaptures).toHaveLength(1);
      expect(result.current.wasRecovered).toBe(false);

      unmount();
    });

    it('vertraagde sessieherstel herstelt oude sessie niet nadat pre-hydratatie sessie is verwijderd', async () => {
      const oldSession = createNewSession('PARTS', 'BW', 'Oude Sessie');
      oldSession.updatedAt = 1000;
      await saveSession(oldSession, db);

      let resolveDelayedRecover!: () => void;
      const delayedRecoverPromise = new Promise<void>((resolve) => {
        resolveDelayedRecover = resolve;
      });

      const originalOrderBy = db.sessions.orderBy.bind(db.sessions);
      vi.spyOn(db.sessions, 'orderBy').mockImplementation((index) => {
        const collection = originalOrderBy(index);
        const origReverse = collection.reverse.bind(collection);
        collection.reverse = () => {
          const reversed = origReverse();
          const origFilter = reversed.filter.bind(reversed);
          reversed.filter = (fn: (item: ScanSession) => boolean) => {
            const filtered = origFilter(fn);
            const origFirst = filtered.first.bind(filtered);
            filtered.first = (async () => {
              const found = await origFirst();
              await delayedRecoverPromise;
              return found;
            }) as unknown as typeof filtered.first;
            return filtered;
          };
          return reversed;
        };
        return collection;
      });

      const { result, unmount } = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(db),
      });

      await act(async () => {
        await result.current.startNewSession('PARTS', 'Tijdelijke Sessie');
        await result.current.deleteActiveSession();
      });

      expect(result.current.activeSession).toBeNull();

      await act(async () => {
        resolveDelayedRecover();
        await Promise.resolve();
      });

      await waitFor(() => expect(result.current.isHydrated).toBe(true));

      expect(result.current.activeSession).toBeNull();
      expect(result.current.wasRecovered).toBe(false);

      unmount();
    });
  });

  describe('AppSettings persistence in localStorage', () => {
    it('laadt standaardwaarden en bewaart aangepaste instellingen plus Gemini API-key', async () => {
      const hook1 = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(db),
      });
      await waitFor(() => expect(hook1.result.current.isHydrated).toBe(true));

      expect(hook1.result.current.settings).toEqual(DEFAULT_APP_SETTINGS);

      act(() => {
        hook1.result.current.updateSettings({
          geminiApiKey: 'AIza-test-key-12345',
          autoScanEnabled: true,
          stabilizationMs: 950,
          motionSensitivity: 0.75,
          changeThreshold: 0.22,
          defaultColorMode: 'GRAYSCALE',
          dimModeBrightness: 0.08,
        });
      });

      expect(localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBe(
        'AIza-test-key-12345',
      );
      expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).toBeTruthy();

      hook1.unmount();

      const hook2 = renderHook(() => useSessionStore(), {
        wrapper: createWrapper(db),
      });
      await waitFor(() => expect(hook2.result.current.isHydrated).toBe(true));

      expect(hook2.result.current.settings).toEqual({
        geminiApiKey: 'AIza-test-key-12345',
        autoScanEnabled: true,
        stabilizationMs: 950,
        motionSensitivity: 0.75,
        changeThreshold: 0.22,
        defaultColorMode: 'GRAYSCALE',
        dimModeBrightness: 0.08,
      });

      act(() => {
        hook2.result.current.updateSettings({ geminiApiKey: '   ' });
      });
      expect(localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBeNull();
      expect(hook2.result.current.settings.geminiApiKey).toBe('');
      expect(
        JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!).geminiApiKey,
      ).toBe('');

      hook2.unmount();
    });

    it('behoudt losse geminiApiKey bij corrupte settings-JSON en trimt whitespace consistente sleutels', () => {
      localStorage.setItem(
        GEMINI_API_KEY_STORAGE_KEY,
        '  AIza-standalone-behouden  ',
      );
      localStorage.setItem(SETTINGS_STORAGE_KEY, '{corrupt-json');

      expect(loadSettings()).toEqual({
        ...DEFAULT_APP_SETTINGS,
        geminiApiKey: 'AIza-standalone-behouden',
      });

      localStorage.setItem(SETTINGS_STORAGE_KEY, 'null');
      expect(loadSettings()).toEqual({
        ...DEFAULT_APP_SETTINGS,
        geminiApiKey: 'AIza-standalone-behouden',
      });

      saveSettings({
        ...DEFAULT_APP_SETTINGS,
        geminiApiKey: '  AIza-getrimd  ',
      });
      expect(localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBe(
        'AIza-getrimd',
      );
      expect(
        JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!).geminiApiKey,
      ).toBe('AIza-getrimd');

      saveSettings({
        ...DEFAULT_APP_SETTINGS,
        geminiApiKey: '   \t\n  ',
      });
      expect(localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBeNull();
      expect(
        JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!).geminiApiKey,
      ).toBe('');
      expect(loadSettings().geminiApiKey).toBe('');
    });
  });
});
