import { NETWORK_CONFIG, NetworkName } from "@railgun-community/shared-models";
import { ArtifactStore, getProver, loadProvider, startRailgunEngine } from "@railgun-community/wallet";

// level-js has no TypeScript declarations — import as untyped and cast.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const LevelDB = require("level-js") as new (
  name: string,
) => import("abstract-leveldown").AbstractLevelDOWN;

// ── singleton promises ────────────────────────────────────────────────────
let initPromise: Promise<void> | null = null;
const loadedProviders = new Set<NetworkName>();

// ── artifact store (caches WASM proof files in IndexedDB via level-js) ────
function createArtifactStore(): ArtifactStore {
  // DB name bumped to v2 to abandon data corrupted by the v1 serialize bug.
  const db = new LevelDB("incogpay-artifacts-v2");

  // level-js requires an explicit open() before put/get — without it, the
  // internal IndexedDB handle (this.idb) is undefined and operations throw
  // "Cannot read properties of undefined (reading 'transaction')".
  const dbReady = new Promise<void>((resolve, reject) => {
    db.open((err: Error | undefined) => {
      if (err) reject(err);
      else resolve();
    });
  });

  // level-js serialization bug:
  //   _serializeValue calls serialize(value, true) which does:
  //     Buffer.isBuffer(data) ? data : str2bin(String(data))
  //   For plain Uint8Array, Buffer.isBuffer() returns false, so it falls
  //   through to String(uint8array) → "0,97,115,109,..." (comma-separated
  //   bytes as ASCII).  This corrupts binary data on WRITE.
  //
  // Fix: convert Uint8Array to Buffer before put() so Buffer.isBuffer()
  // passes and the raw bytes are preserved.  Use asBuffer:true on get()
  // since the deserialize read path handles Uint8Array correctly via
  // instanceof checks (the bug was only on the write path's isBuffer check).

  const get = async (path: string): Promise<string | Buffer | null> => {
    try {
      await dbReady;
      return await new Promise<Buffer>((resolve, reject) => {
        db.get(path, { asBuffer: true }, (err: Error | undefined, value: Buffer) => {
          if (err) reject(err);
          else resolve(value);
        });
      });
    } catch {
      return null;
    }
  };

  const store = async (_dir: string, path: string, item: string | Uint8Array): Promise<void> => {
    await dbReady;
    // Wrap plain Uint8Array as Buffer so level-js _serializeValue's
    // Buffer.isBuffer() check passes and preserves the raw bytes.
    const value = item instanceof Uint8Array && !Buffer.isBuffer(item)
      ? Buffer.from(item.buffer, item.byteOffset, item.byteLength)
      : item;
    await new Promise<void>((resolve, reject) => {
      db.put(path, value, (err: Error | undefined) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  const exists = async (path: string): Promise<boolean> => {
    try {
      await dbReady;
      await new Promise<unknown>((resolve, reject) => {
        db.get(path, (err: Error | undefined, value: unknown) => {
          if (err) reject(err);
          else resolve(value);
        });
      });
      return true;
    } catch {
      return false;
    }
  };

  return new ArtifactStore(get, store, exists);
}

// ── load snarkjs UMD from /public (avoids Turbopack crash) ─────────────────
let snarkJSPromise: Promise<void> | null = null;
function loadSnarkJS(): Promise<void> {
  if (snarkJSPromise) return snarkJSPromise;
  snarkJSPromise = new Promise<void>((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((globalThis as any).snarkjs) { resolve(); return; }
    const script = document.createElement("script");
    script.src = "/snarkjs.min.js";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load /snarkjs.min.js"));
    document.head.appendChild(script);
  });
  return snarkJSPromise;
}

// ── POI node URLs (public RAILGUN aggregators) ────────────────────────────
const POI_NODES = ["https://ppoi-agg.horsewithsixlegs.xyz"];

// ── RPC endpoints per network ────────────────────────────────────────────
// Uses our own API proxy (same-origin, no CORS) as both providers.
// The RAILGUN SDK requires ≥2 providers for its FallbackProvider config.
function getBaseUrl(): string {
  if (typeof window !== "undefined") return window.location.origin;
  return process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
}

const PROXY_NETWORKS: Record<NetworkName, string> = {
  [NetworkName.Arbitrum]: "arbitrum",
  [NetworkName.Ethereum]: "ethereum",
  [NetworkName.Polygon]: "polygon",
  [NetworkName.BNBChain]: "bnb",
} as Record<NetworkName, string>;

// ── public API ────────────────────────────────────────────────────────────

/**
 * Lazily initialise the RAILGUN engine (no provider loading).
 * Safe to call from any module; the engine is started exactly once.
 */
export async function ensureEngine(): Promise<void> {
  if (!initPromise) {
    initPromise = doInit();
  }
  return initPromise;
}

/**
 * Ensure the provider for a specific network is loaded.
 * Call this before any operation that needs on-chain data for a specific chain.
 * Lazy — only loads the requested chain, not all chains.
 */
export async function ensureProvider(networkName: NetworkName): Promise<void> {
  await ensureEngine();

  if (loadedProviders.has(networkName)) return;

  const proxyKey = PROXY_NETWORKS[networkName];
  if (!proxyKey) throw new Error(`No RPC configured for ${networkName}`);

  const base = getBaseUrl();
  const proxyUrl = `${base}/api/rpc/${proxyKey}`;
  const { chain } = NETWORK_CONFIG[networkName];

  console.log(`[IncogPay] Loading provider for ${networkName} via ${proxyUrl}`);

  await loadProvider(
    {
      chainId: chain.id,
      providers: [
        { provider: proxyUrl, priority: 1, weight: 2 },
        { provider: proxyUrl, priority: 2, weight: 1 },
      ],
    },
    networkName,
  );

  loadedProviders.add(networkName);
  console.log(`[IncogPay] Provider loaded for ${networkName}`);
}

async function doInit(): Promise<void> {
  const db = new LevelDB("incogpay-engine");

  // Explicitly open the engine DB before passing to startRailgunEngine.
  // level-js requires open() before any operation — without it, the internal
  // IDB handle is undefined and PPOI's getIndexedDBStore() crashes with
  // "Cannot read properties of undefined (reading 'transaction')".
  await new Promise<void>((resolve, reject) => {
    db.open((err: Error | undefined) => {
      if (err) reject(err);
      else resolve();
    });
  });

  const artifactStore = createArtifactStore();

  await startRailgunEngine(
    "incogpay", // walletSource (max 16 chars, lowercase)
    db, // LevelDOWN-compatible database
    false, // shouldDebug
    artifactStore, // persistent artifact storage
    false, // useNativeArtifacts (false for browser / WASM)
    false, // skipMerkletreeScans
    POI_NODES, // PPOI aggregator nodes
  );

  // Register the snarkjs groth16 prover for ZK proof generation.
  // snarkjs is loaded as a UMD script from /public (Turbopack crashes on
  // the npm package's internal file references).  The script is loaded
  // lazily so engine init doesn't block page load.
  await loadSnarkJS();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const groth16 = (globalThis as any).snarkjs?.groth16;
  if (!groth16) throw new Error("snarkjs failed to load — groth16 not found on globalThis");
  getProver().setSnarkJSGroth16(groth16);
}
