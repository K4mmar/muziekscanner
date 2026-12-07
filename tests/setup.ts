import 'fake-indexeddb/auto';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';

// happy-dom's userland Blob stores bytes on a Symbol key that fake-indexeddb's
// structuredClone strips. Patching Blob/File to node:buffer preserves binary
// fidelity across IndexedDB writes/reads while URL.createObjectURL delegates
// cleanly to Node's native createObjectURL.
const NativeBlob = NodeBlob as unknown as typeof globalThis.Blob;
const NativeFile = NodeFile as unknown as typeof globalThis.File;

globalThis.Blob = NativeBlob;
globalThis.File = NativeFile;

if (typeof window !== 'undefined') {
  window.Blob = NativeBlob;
  window.File = NativeFile;
}
