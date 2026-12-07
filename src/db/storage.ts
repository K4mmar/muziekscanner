import Dexie, { type DexieOptions, type Table } from 'dexie';
import type {
  BlobRecord,
  BlobStoreKind,
  ManagedObjectUrl,
  ScanSession,
} from '../types/scanner';

export const DB_NAME = 'MuziekScannerDB';

export class MuziekScannerDB extends Dexie {
  sessions!: Table<ScanSession, string>;
  rawBlobs!: Table<BlobRecord, string>;
  processedBlobs!: Table<BlobRecord, string>;

  constructor(name = DB_NAME, options?: DexieOptions) {
    const resolvedOptions: DexieOptions | undefined = options?.indexedDB
      ? options
      : typeof globalThis.indexedDB !== 'undefined'
        ? {
            ...options,
            indexedDB: globalThis.indexedDB,
            IDBKeyRange: globalThis.IDBKeyRange,
          }
        : options;

    super(name, resolvedOptions);
    this.version(1).stores({
      sessions: 'id, updatedAt, status',
      rawBlobs: 'key, sessionId, createdAt',
      processedBlobs: 'key, sessionId, createdAt',
    });
  }
}

let defaultDb: MuziekScannerDB | null = null;

export function getDefaultDb(): MuziekScannerDB {
  if (!defaultDb) {
    defaultDb = new MuziekScannerDB();
  }
  return defaultDb;
}

export function setDefaultDb(instance: MuziekScannerDB | null): void {
  defaultDb = instance;
}

// --- Zero-Base64 Validation Guards ---

export function isDataUrl(value: string): boolean {
  return /^\s*data:[^,]*;base64,/i.test(value) || /^\s*data:image\//i.test(value);
}

export function looksLikeBase64Payload(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 256 && /^[A-Za-z0-9+/\r\n]+={0,2}$/.test(trimmed);
}

export function isBlobInstance(value: unknown): value is Blob {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return true;
  }
  const candidate = value as Partial<Blob>;
  return (
    typeof candidate.arrayBuffer === 'function' &&
    typeof candidate.slice === 'function' &&
    typeof candidate.size === 'number'
  );
}

function findBase64Path(
  value: unknown,
  path: string,
  visited: WeakSet<object>,
): string | null {
  if (typeof value === 'string') {
    if (isDataUrl(value) || looksLikeBase64Payload(value)) {
      return path;
    }
    return null;
  }

  if (typeof value !== 'object' || value === null) {
    return null;
  }

  if (
    isBlobInstance(value) ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Date
  ) {
    return null;
  }

  if (visited.has(value)) {
    return null;
  }
  visited.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findBase64Path(value[i], `${path}[${i}]`, visited);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isDataUrl(key) || looksLikeBase64Payload(key)) {
      return `${path}.<key>`;
    }
    const hit = findBase64Path(entry, `${path}.${key}`, visited);
    if (hit) {
      return hit;
    }
  }

  return null;
}

export function containsBase64(value: unknown): boolean {
  return findBase64Path(value, 'root', new WeakSet<object>()) !== null;
}

export function assertNoBase64(value: unknown, context = 'state'): void {
  const offendingPath = findBase64Path(value, context, new WeakSet<object>());
  if (offendingPath !== null) {
    throw new Error(
      `Base64-data is niet toegestaan in ${offendingPath}. Gebruik uitsluitend IndexedDB Blobs en ObjectURLs.`,
    );
  }
}

// --- Session & Blob CRUD Helpers ---

export interface PutBlobInput {
  key: string;
  sessionId: string;
  blob: Blob;
  mimeType?: string;
  createdAt?: number;
}

export async function saveSession(
  session: ScanSession,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<void> {
  assertNoBase64(session, 'saveSession');

  const rawCaptures = Array.isArray(session.rawCaptures)
    ? [...session.rawCaptures]
    : [];
  const rawCaptureIds = rawCaptures.map((capture) => capture.id);

  const normalized: ScanSession = {
    ...session,
    rawCaptures,
    rawCaptureIds,
    updatedAt:
      typeof session.updatedAt === 'number' &&
      Number.isFinite(session.updatedAt) &&
      session.updatedAt > 0
        ? session.updatedAt
        : Date.now(),
  };

  await db.sessions.put(normalized);
}

export async function getSession(
  id: string,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<ScanSession | undefined> {
  return db.sessions.get(id);
}

export async function getLatestRecoverableSession(
  db: MuziekScannerDB = getDefaultDb(),
): Promise<ScanSession | undefined> {
  return db.sessions
    .orderBy('updatedAt')
    .reverse()
    .filter(
      (session) =>
        session.status === 'CAPTURING' ||
        session.status === 'PROCESSING' ||
        session.status === 'REVIEW',
    )
    .first();
}

export async function listSessions(
  db: MuziekScannerDB = getDefaultDb(),
): Promise<ScanSession[]> {
  return db.sessions.orderBy('updatedAt').reverse().toArray();
}

function buildBlobRecord(input: PutBlobInput, context: string): BlobRecord {
  if (!isBlobInstance(input.blob)) {
    throw new Error(
      `${context}: verwacht een echte Blob, maar ontving een ongeldige waarde.`,
    );
  }

  assertNoBase64(
    {
      key: input.key,
      sessionId: input.sessionId,
      mimeType: input.mimeType,
    },
    context,
  );

  return {
    key: input.key,
    sessionId: input.sessionId,
    mimeType: input.mimeType || input.blob.type || 'application/octet-stream',
    blob: input.blob,
    createdAt: input.createdAt ?? Date.now(),
  };
}

export async function putRawBlob(
  input: PutBlobInput,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<string> {
  const record = buildBlobRecord(input, 'putRawBlob');
  await db.rawBlobs.put(record);
  return record.key;
}

export async function getRawBlob(
  key: string,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<Blob | undefined> {
  const record = await db.rawBlobs.get(key);
  return record?.blob;
}

export async function getRawBlobRecord(
  key: string,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<BlobRecord | undefined> {
  return db.rawBlobs.get(key);
}

export async function putProcessedBlob(
  input: PutBlobInput,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<string> {
  const record = buildBlobRecord(input, 'putProcessedBlob');
  await db.processedBlobs.put(record);
  return record.key;
}

export async function getProcessedBlob(
  key: string,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<Blob | undefined> {
  const record = await db.processedBlobs.get(key);
  return record?.blob;
}

export async function getProcessedBlobRecord(
  key: string,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<BlobRecord | undefined> {
  return db.processedBlobs.get(key);
}

export async function deleteSessionWithBlobs(
  sessionId: string,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<void> {
  await db.transaction(
    'rw',
    [db.sessions, db.rawBlobs, db.processedBlobs],
    async () => {
      await db.rawBlobs.where('sessionId').equals(sessionId).delete();
      await db.processedBlobs.where('sessionId').equals(sessionId).delete();
      await db.sessions.delete(sessionId);
    },
  );
}

// --- ObjectURL Lifecycle Helpers ---

const activeObjectUrls = new Set<string>();

export function createManagedObjectUrl(blob: Blob): ManagedObjectUrl {
  if (!isBlobInstance(blob)) {
    throw new Error(
      'createManagedObjectUrl: verwacht een echte Blob om een ObjectURL te maken.',
    );
  }

  const url = URL.createObjectURL(blob);
  activeObjectUrls.add(url);
  let revoked = false;

  return {
    url,
    revoke: () => {
      if (revoked) {
        return;
      }
      revoked = true;
      if (activeObjectUrls.delete(url)) {
        URL.revokeObjectURL(url);
      }
    },
  };
}

export async function withObjectUrl<T>(
  blobKey: string,
  store: BlobStoreKind,
  fn: (url: string) => Promise<T> | T,
  db: MuziekScannerDB = getDefaultDb(),
): Promise<T> {
  const blob =
    store === 'raw'
      ? await getRawBlob(blobKey, db)
      : await getProcessedBlob(blobKey, db);

  if (!blob) {
    throw new Error(
      `Geen Blob gevonden in ${store === 'raw' ? 'rawBlobs' : 'processedBlobs'} voor sleutel "${blobKey}".`,
    );
  }

  const managed = createManagedObjectUrl(blob);
  try {
    return await fn(managed.url);
  } finally {
    managed.revoke();
  }
}

export function revokeAllObjectUrls(): number {
  const urls = [...activeObjectUrls];
  for (const url of urls) {
    activeObjectUrls.delete(url);
    URL.revokeObjectURL(url);
  }
  return urls.length;
}

export function getActiveObjectUrlCount(): number {
  return activeObjectUrls.size;
}
