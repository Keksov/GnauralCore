// FB1.1 (file-browser plan, FB-D1): the source-provider abstraction for the universal file-open
// dialog. A FileSourceProvider exposes a filesystem-shaped source (local disk now; remote Bun
// agents / DB / web later) behind one interface, so the dialog UI is source-agnostic. The server
// keeps a registry keyed by provider id; the loopback-only browse server (FB-D2) dispatches through
// it. All OS-specific detail (drive letters vs '/', FB-D3) lives inside a provider, never in the UI.
// NP7.16 (NP-D47): the browser gained its first and only WRITE — «Создать папку» in the folder
// picker — so the interface carries createDir; its closed failure vocabulary is shared (protocol.ts).

// The data shapes (FsEntry/FsRoot/ListDirResult/StatResult) live in the protocol of the file browser's
// owner, GnauralCore (GCY3.1, GCY-D23; before it — the shared protocol), so the UI consumes the exact
// same types (FB-D1). Re-exported here so server modules can keep importing them from
// "./fs-browser-provider".
export type {
  FsEntry,
  FsEntryKind,
  FsRoot,
  FsRootKind,
  ListDirResult,
  StatResult,
} from "./protocol"

// NP7.16 (NP-D48): WHY a folder could not be created — the closed vocabulary every provider maps
// its own failures onto lives in the same protocol, next to FsEntry, so the UI classifies by the
// very same list (see the comment there). Re-exported for the server modules, like the shapes above.
export type { FsCreateDirFailure } from "./protocol"

import type { FsCreateDirFailure, FsEntry, FsRoot, ListDirResult, StatResult } from "./protocol"

export interface ListDirOptions {
  // Include dotfiles / hidden entries. Default false.
  readonly showHidden?: boolean
  // Reserved for a future server-side sort+paginate path for very large dirs (FB-D6); unused now.
}

/** A provider's refusal to create a folder: the classified `reason` plus the raw detail for the log. */
export class FsCreateDirError extends Error {
  readonly reason: FsCreateDirFailure

  constructor(aReason: FsCreateDirFailure, aMessage: string) {
    super(aMessage)
    this.name = "FsCreateDirError"
    this.reason = aReason
  }
}

export interface FileSourceProvider {
  readonly id: string
  listRoots(): Promise<readonly FsRoot[]>
  listDir(aPath: string, aOptions?: ListDirOptions): Promise<ListDirResult>
  stat(aPath: string): Promise<StatResult>
  /**
   * NP7.16 (NP-D47): create EXACTLY ONE folder `aName` directly inside the EXISTING folder
   * `aParent` — never a chain of missing parents. Resolves to the new folder's entry; rejects with
   * an FsCreateDirError naming the reason. The ONLY write the file browser can do.
   */
  createDir(aParent: string, aName: string): Promise<FsEntry>
}

export interface FsProviderRegistry {
  register(aProvider: FileSourceProvider): void
  get(aId: string): FileSourceProvider | undefined
  ids(): readonly string[]
}

export const createFsProviderRegistry = (): FsProviderRegistry => {
  const providers = new Map<string, FileSourceProvider>()

  return {
    register(aProvider) {
      providers.set(aProvider.id, aProvider)
    },
    get(aId) {
      return providers.get(aId)
    },
    ids() {
      return [...providers.keys()]
    },
  }
}
