import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  http,
  type Address,
} from "viem";
import {
  AGENT_ID_REGISTRY,
  BADGE_TIERS,
  CHAIN,
  DAILYFEST_ADDRESS,
  DAILYFEST_DEPLOYED,
  DAILYFEST_START_BLOCK,
  DISHES,
  dishImage,
  dishIndexForDay,
  utcDayNow,
} from "./config";
import { dailyFestAbi, registryAbi } from "./abi";

declare global {
  interface Window {
    ethereum?: {
      request: (args: { method: string; params?: unknown }) => Promise<unknown>;
      on?: (event: string, handler: (...args: unknown[]) => void) => void;
      removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
    };
  }
}

// Explicit RPC fallbacks instead of viem's single default endpoint
// (56.rpc.thirdweb.com): that endpoint is slow under load and caps
// eth_getLogs at 1000 blocks, which silently broke the leaderboard,
// stats and activity feed (QA 2026-12-07). Ordered fallback, no ranking,
// so behaviour is deterministic; each transport retries once.
const RPC_URLS = [
  "https://bsc-rpc.publicnode.com",
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed4.bnbchain.org",
  "https://56.rpc.thirdweb.com",
] as const;

const publicClient = createPublicClient({
  chain: CHAIN,
  transport: fallback(
    RPC_URLS.map((url) => http(url, { timeout: 15_000, retryCount: 1 })),
    { rank: false }
  ),
});

// --- eth_getLogs walks (activity feed + shelf mint days) ------------------
// The shared publicClient's fallback transport retries the whole endpoint
// chain up to 3 times and surfaces only the last endpoint's error. Under
// public-RPC rate limiting that turned every getLogs into ~12s of
// penalty-box waits and hid whether a failure was a range cap or a
// throttle — combined with the old fixed 900-block sequential walk (~400
// chunks to collect 15 sparse activity rows at BSC's ~0.45s block time)
// and a 60s refresh spawning overlapping scans, the activity feed never
// settled on the live site (perpetual "Loading…", QA 2026-12-07).
//
// The walks below therefore try endpoints explicitly, one pass each, with
// per-endpoint segment sizes (publicnode allows 50,000-block ranges;
// thirdweb caps at 1,000), throttle backoff per endpoint, a hard deadline,
// and progressive rendering. The UI always reaches rows or the explicit
// error state.
const MIN_SEGMENT = 900n;
const SCAN_DEADLINE_MS = 45_000;
const DEADLINE_ERR = "log scan deadline exceeded";

function makeLogClient(url: string) {
  return createPublicClient({
    chain: CHAIN,
    transport: http(url, { timeout: 10_000, retryCount: 0 }),
  });
}
type LogClient = ReturnType<typeof makeLogClient>;

// JSON-RPC batch variant for the activity enumeration reads: same-tick
// eth_calls ride in one HTTP request, which public-RPC rate limiters count
// once — verified live 2026-12-07 (10 calls in ~0.2s from a network whose
// single calls were being 429-throttled).
function makeBatchClient(url: string) {
  return createPublicClient({
    chain: CHAIN,
    transport: http(url, { timeout: 10_000, retryCount: 0, batch: true }),
  });
}

type LogEndpoint = {
  client: LogClient;
  batchClient: LogClient;
  maxSeg: bigint;
  throttledUntil: number;
  throttleStreak: number;
};

// Learned caps/throttles persist across walks (module state): a range cap
// or throttle discovered by one scan is respected by the next. Both
// publicnode hosts cap eth_getLogs ranges at 10,000 blocks but throttle
// independently, so when one rate-limits the other usually still serves —
// verified live 2026-12-07 while bsc-rpc was rate-limiting this network
// and bsc answered normally.
const logEndpoints: LogEndpoint[] = [
  { url: "https://bsc-rpc.publicnode.com", maxSeg: 9_500n },
  { url: "https://bsc.publicnode.com", maxSeg: 9_500n },
  { url: "https://56.rpc.thirdweb.com", maxSeg: 900n },
  { url: "https://bsc-dataseed.binance.org", maxSeg: 900n },
  { url: "https://bsc-dataseed4.bnbchain.org", maxSeg: 900n },
].map(({ url, maxSeg }) => ({
  client: makeLogClient(url),
  batchClient: makeBatchClient(url),
  maxSeg,
  throttledUntil: 0,
  throttleStreak: 0,
}));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof Error) {
      parts.push(cur.message);
      cur = (cur as { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.join(" | ");
}

function isRangeError(e: unknown): boolean {
  return /maximum block range|number of requested blocks|log response size|block range/i.test(
    errorText(e)
  );
}

function isRateLimitError(e: unknown): boolean {
  return (
    /rate limit|limit exceeded|exceeds defined limit|too many requests|status: 429/i.test(
      errorText(e)
    ) && !isRangeError(e)
  );
}

// Run one segment's getLogs calls in parallel, bounded by the walk
// deadline. The race guarantees the walk settles even if a transport hangs
// past its own timeout; the orphaned request dies on its transport timeout
// without blocking the UI.
async function fetchSegmentLogs(
  deadline: number,
  calls: Array<() => Promise<unknown>>
): Promise<unknown[]> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(DEADLINE_ERR);
  return Promise.race([
    Promise.all(calls.map((c) => c())),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(DEADLINE_ERR)), remaining)
    ),
  ]);
}

// Latest block via the log endpoints, deadline-bounded (the walk deadline
// alone cannot bound a hanging head read).
async function latestBlock(): Promise<bigint> {
  const deadline = Date.now() + 12_000;
  let lastErr: unknown;
  for (const ep of logEndpoints) {
    try {
      const [n] = await fetchSegmentLogs(deadline, [() => ep.client.getBlockNumber()]);
      return n as bigint;
    } catch (e) {
      if (e instanceof Error && e.message === DEADLINE_ERR) break;
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("could not read latest block");
}

type SegmentCalls = (
  client: LogClient,
  from: bigint,
  to: bigint
) => Array<() => Promise<unknown>>;

// Fetch one backwards segment ending at `to`. Tries endpoints in order,
// skipping throttled ones; a range rejection shrinks that endpoint's
// segment and retries it; a rate limit throttles that endpoint (backoff
// doubling per consecutive throttle) and moves on. Returns null when every
// endpoint failed this round. Throws only DEADLINE_ERR.
async function fetchSegment(
  to: bigint,
  deadline: number,
  makeCalls: SegmentCalls
): Promise<{ from: bigint; results: unknown[] } | null> {
  for (const ep of logEndpoints) {
    if (Date.now() < ep.throttledUntil) continue;
    for (let shrink = 0; shrink < 3; shrink++) {
      const from =
        to - ep.maxSeg + 1n < DAILYFEST_START_BLOCK
          ? DAILYFEST_START_BLOCK
          : to - ep.maxSeg + 1n;
      try {
        const results = await fetchSegmentLogs(deadline, makeCalls(ep.client, from, to));
        ep.throttleStreak = 0;
        return { from, results };
      } catch (e) {
        if (e instanceof Error && e.message === DEADLINE_ERR) throw e;
        if (isRangeError(e) && ep.maxSeg > MIN_SEGMENT) {
          ep.maxSeg = ep.maxSeg / 2n < MIN_SEGMENT ? MIN_SEGMENT : ep.maxSeg / 2n;
          continue;
        }
        if (isRateLimitError(e)) {
          ep.throttleStreak++;
          ep.throttledUntil =
            Date.now() + Math.min(4_000 * 2 ** (ep.throttleStreak - 1), 12_000);
        }
        break;
      }
    }
  }
  return null;
}

// Walk backwards from `latest`, newest segment first, invoking onSegment
// with each segment's log results. When every endpoint fails a round, the
// walk waits for the earliest throttle expiry and retries (bounded rounds,
// bounded by the deadline). failed=true means the walk gave up before
// reaching the festival start block or stopWhen().
async function walkBackLogs(opts: {
  latest: bigint;
  makeCalls: SegmentCalls;
  onSegment: (results: unknown[]) => void;
  stopWhen: () => boolean;
}): Promise<{ failed: boolean }> {
  const deadline = Date.now() + SCAN_DEADLINE_MS;
  let to = opts.latest;
  let nullRounds = 0;
  while (to >= DAILYFEST_START_BLOCK && !opts.stopWhen()) {
    let seg: { from: bigint; results: unknown[] } | null;
    try {
      seg = await fetchSegment(to, deadline, opts.makeCalls);
    } catch (e) {
      if (e instanceof Error && e.message === DEADLINE_ERR) return { failed: true };
      throw e;
    }
    if (seg === null) {
      nullRounds++;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || nullRounds >= 5) return { failed: true };
      const soonest = Math.min(...logEndpoints.map((ep) => ep.throttledUntil));
      await sleep(Math.min(Math.max(soonest - Date.now(), 500), remaining, 6_000));
      continue;
    }
    nullRounds = 0;
    opts.onSegment(seg.results);
    if (seg.from === DAILYFEST_START_BLOCK) break;
    to = seg.from - 1n;
  }
  return { failed: false };
}

// The contract stores the streak as of the last mint; a streak whose last
// mint was before yesterday has already ended (the next mint restarts at
// 1). The live "current streak" is therefore 0 for lapsed festgoers.
function effectiveStreak(current: bigint, lastMintDay: bigint, today: number): bigint {
  return lastMintDay >= BigInt(today - 1) ? current : 0n;
}

const dishMintedEvent = dailyFestAbi.find((x) => x.type === "event" && x.name === "DishMinted")!;
const badgeClaimedEvent = dailyFestAbi.find((x) => x.type === "event" && x.name === "BadgeClaimed")!;

function short(addr: string) {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function errorCode(e: unknown): number | undefined {
  if (typeof e === "object" && e !== null && "code" in e) {
    const c = (e as { code?: unknown }).code;
    return typeof c === "number" ? c : undefined;
  }
  return undefined;
}

function fmtCountdown(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

type MintLog = {
  user: string;
  day: bigint;
  dishIndex: number;
  streak: bigint;
  tokenId: bigint;
  blockNumber: bigint;
};
type BadgeLog = { user: string; tier: number; tokenId: bigint; blockNumber: bigint };
type ActivityRow =
  | { kind: "dish"; tokenId: bigint; user: string; dishIndex: number; streak: bigint }
  | { kind: "badge"; tokenId: bigint; user: string; tier: number };

// Scan DishMinted logs for one user, walking backwards from the latest
// block. Stops early once `expected` logs (the user's lifetime mint count)
// are found, so the earliest day per dish is exact. Best-effort decoration
// for the shelf: returns whatever was found if the walk fails or hits its
// deadline; shelf membership itself comes from hasDish reads.
async function scanUserMintLogs(user: Address, expected: number): Promise<MintLog[]> {
  if (expected <= 0) return [];
  const latest = await latestBlock();
  const out: MintLog[] = [];
  await walkBackLogs({
    latest,
    makeCalls: (client, from, to) => [
      () =>
        client.getLogs({
          address: DAILYFEST_ADDRESS,
          event: dishMintedEvent,
          args: { user },
          fromBlock: from,
          toBlock: to,
        }),
    ],
    onSegment: ([logs]) => {
      for (const l of logs as Array<{ args: MintLog; blockNumber: bigint }>) {
        out.push({ ...l.args, blockNumber: l.blockNumber });
      }
    },
    stopWhen: () => out.length >= expected,
  });
  return out;
}

// Read one batch of eth_calls through the log endpoints, one pass each
// (the shared publicClient's fallback retries the whole chain up to 3
// times, which under throttling stretched 31 reads to ~27s; single-pass
// endpoint rotation settles in seconds). Rate limits throttle the endpoint
// for later batches/walks. Throws only DEADLINE_ERR or when every endpoint
// failed the batch.
async function readBatch(
  calls: Array<(client: LogClient) => Promise<unknown>>,
  deadline: number
): Promise<unknown[]> {
  for (const ep of logEndpoints) {
    if (Date.now() < ep.throttledUntil) continue;
    try {
      const results = await fetchSegmentLogs(
        deadline,
        calls.map((c) => () => c(ep.batchClient))
      );
      ep.throttleStreak = 0;
      return results;
    } catch (e) {
      if (e instanceof Error && e.message === DEADLINE_ERR) throw e;
      if (isRateLimitError(e)) {
        ep.throttleStreak++;
        ep.throttledUntil =
          Date.now() + Math.min(4_000 * 2 ** (ep.throttleStreak - 1), 12_000);
      }
    }
  }
  throw new Error("activity enumeration failed on all endpoints");
}

// Primary activity path: enumerate the newest tokens directly. Token ids
// are sequential across dishes and badges (every mint/claim creates exactly
// one token), tokens are soulbound (owner == minter), and tokenURI
// metadata is generated on-chain (Kind/Dish/Day/Streak-at-mint for dishes,
// Kind/Tier for badges) — so the last `want` tokens are exactly the `want`
// most recent activity rows, in order. That is ~31 batched eth_calls
// instead of hundreds of eth_getLogs segments, which settles in seconds
// even when public RPCs throttle getLogs (the perpetual-Loading defect).
// The event walk below remains as fallback if enumeration ever fails.
async function enumerateRecentActivity(want: number): Promise<ActivityRow[]> {
  const deadline = Date.now() + 30_000;
  const [total] = await readBatch(
    [
      (client) =>
        client.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "totalMinted",
        }),
    ],
    deadline
  );
  const n = Number(total as bigint);
  if (n === 0) return [];
  const ids: number[] = [];
  for (let id = Math.max(0, n - want); id < n; id++) ids.push(id);
  const rows: ActivityRow[] = [];
  // Batches of 5 tokens (10 reads per JSON-RPC batch request) — three
  // requests total for 15 rows.
  for (let i = 0; i < ids.length; i += 5) {
    const batch = ids.slice(i, i + 5);
    const results = await readBatch(
      batch.flatMap((id) => [
        (client: LogClient) =>
          client.readContract({
            address: DAILYFEST_ADDRESS,
            abi: dailyFestAbi,
            functionName: "ownerOf",
            args: [BigInt(id)],
          }),
        (client: LogClient) =>
          client.readContract({
            address: DAILYFEST_ADDRESS,
            abi: dailyFestAbi,
            functionName: "tokenURI",
            args: [BigInt(id)],
          }),
      ]),
      deadline
    );
    batch.forEach((id, j) => {
      rows.push(
        activityRowFromToken(BigInt(id), results[j * 2] as string, results[j * 2 + 1] as string)
      );
    });
  }
  return rows.sort((a, b) => (b.tokenId > a.tokenId ? 1 : -1));
}

function activityRowFromToken(tokenId: bigint, owner: string, uri: string): ActivityRow {
  const prefix = "data:application/json;base64,";
  if (!uri.startsWith(prefix)) throw new Error("unexpected tokenURI format");
  const json = new TextDecoder().decode(
    Uint8Array.from(atob(uri.slice(prefix.length)), (c) => c.charCodeAt(0))
  );
  const meta = JSON.parse(json) as {
    attributes?: Array<{ trait_type: string; value: string | number }>;
  };
  const attr = (name: string) => meta.attributes?.find((a) => a.trait_type === name)?.value;
  const kind = attr("Kind");
  if (kind === "Dish") {
    const dishIndex = DISHES.findIndex((d) => d.name === attr("Dish"));
    const streak = attr("Streak at mint");
    if (dishIndex < 0 || typeof streak !== "number") {
      throw new Error("dish metadata incomplete");
    }
    return { kind: "dish", tokenId, user: owner, dishIndex, streak: BigInt(streak) };
  }
  if (kind === "Badge") {
    const tier = BADGE_TIERS.find((t) => t.name === attr("Tier"))?.tier;
    if (!tier) throw new Error("badge metadata incomplete");
    return { kind: "badge", tokenId, user: owner, tier };
  }
  throw new Error("unknown token kind");
}

// Fallback activity path: scan DishMinted + BadgeClaimed logs (one combined
// getLogs call per segment), walking backwards from the latest block until
// enough rows are found. Rows stream to onProgress as segments land, so
// today's mints render within seconds even when throttled endpoints stretch
// the full walk. A walk that fails with zero rows collected is an error
// (the UI must say "couldn't load", never the false "no mints yet");
// partial rows are returned as-is because they are truthful, just shorter.
async function scanRecentActivityByLogs(
  want = 15,
  onProgress?: (rows: ActivityRow[]) => void
): Promise<ActivityRow[]> {
  const latest = await latestBlock();
  const rows: ActivityRow[] = [];
  const sorted = () =>
    rows
      .slice()
      .sort((a, b) => (b.tokenId > a.tokenId ? 1 : b.tokenId < a.tokenId ? -1 : 0))
      .slice(0, want);
  const { failed } = await walkBackLogs({
    latest,
    makeCalls: (client, from, to) => [
      () =>
        client.getLogs({
          address: DAILYFEST_ADDRESS,
          events: [dishMintedEvent, badgeClaimedEvent],
          fromBlock: from,
          toBlock: to,
        }),
    ],
    onSegment: ([logs]) => {
      for (const l of logs as Array<{ eventName: string; args: MintLog & BadgeLog }>) {
        if (l.eventName === "DishMinted") {
          rows.push({
            kind: "dish",
            tokenId: l.args.tokenId,
            user: l.args.user,
            dishIndex: Number(l.args.dishIndex),
            streak: l.args.streak,
          });
        } else if (l.eventName === "BadgeClaimed") {
          rows.push({
            kind: "badge",
            tokenId: l.args.tokenId,
            user: l.args.user,
            tier: Number(l.args.tier),
          });
        }
      }
      onProgress?.(sorted());
    },
    stopWhen: () => rows.length >= want,
  });
  if (failed && rows.length === 0) {
    throw new Error("activity scan failed");
  }
  return sorted();
}

// Recent activity: token enumeration first (deadline-bounded), event-log
// walk as fallback. Either path settles into rows or throws into the UI's
// explicit error state — never perpetual loading.
async function scanRecentActivity(
  want = 15,
  onProgress?: (rows: ActivityRow[]) => void
): Promise<ActivityRow[]> {
  try {
    return await enumerateRecentActivity(want);
  } catch {
    return scanRecentActivityByLogs(want, onProgress);
  }
}

type MineState = {
  current: bigint;
  best: bigint;
  lifetime: bigint;
  lastMintDay: bigint;
  canMint: boolean;
  distinct: bigint;
  shelf: boolean[];
  dishDays: (bigint | null)[];
  badges: boolean[];
};

type LbRow = {
  address: string;
  current: bigint;
  effective: bigint;
  best: bigint;
  lifetime: bigint;
  lastMintDay: bigint;
};

export default function App() {
  const [account, setAccount] = useState<Address | null>(null);
  const [holder, setHolder] = useState<boolean | null>(null);
  const [handle, setHandle] = useState<string>("");
  const [busy, setBusy] = useState<string>("");
  const [error, setError] = useState<string>("");

  const [nowMs, setNowMs] = useState<number>(Date.now());
  // The chain is the source of truth for today's dish; the local UTC clock
  // is only the pre-load fallback (a skewed device clock must not show a
  // dish the contract is not serving).
  const [chainDish, setChainDish] = useState<{ index: number; day: number } | null>(null);
  // Chain clock anchor: latest block timestamp + local fetch time, so the
  // countdown ticks from chain time, not a possibly skewed device clock.
  const [chainClock, setChainClock] = useState<{ tsMs: number; fetchedAtMs: number } | null>(null);
  const today = chainDish ? chainDish.day : utcDayNow();
  const todayDishIdx = chainDish ? chainDish.index : dishIndexForDay(today);
  const todayDish = DISHES[todayDishIdx];
  const nextMidnightMs = (today + 1) * 86400 * 1000;
  const effectiveNowMs = chainClock ? chainClock.tsMs + (nowMs - chainClock.fetchedAtMs) : nowMs;
  const countdown = fmtCountdown(nextMidnightMs - effectiveNowMs);

  const [stats, setStats] = useState<{ total: bigint; festgoers: bigint } | null>(null);
  const [statsError, setStatsError] = useState(false);
  const [mine, setMine] = useState<MineState | null>(null);
  const [mineLoading, setMineLoading] = useState(false);
  const [mineError, setMineError] = useState(false);
  const [leaderboard, setLeaderboard] = useState<LbRow[]>([]);
  const [lbLoading, setLbLoading] = useState<boolean>(DAILYFEST_DEPLOYED);
  const [lbError, setLbError] = useState(false);
  const [activity, setActivity] = useState<ActivityRow[]>([]);
  const [actLoading, setActLoading] = useState<boolean>(DAILYFEST_DEPLOYED);
  const [actError, setActError] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const walletClient = useMemo(() => {
    if (!window.ethereum) return null;
    return createWalletClient({ chain: CHAIN, transport: custom(window.ethereum) });
  }, [account]);

  const loadStats = useCallback(async () => {
    if (!DAILYFEST_DEPLOYED) return;
    try {
      const [total, festgoers, dish] = await Promise.all([
        publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "totalMinted",
        }),
        publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "uniqueFestgoers",
        }),
        publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "todaysDish",
        }),
      ]);
      setStats({ total, festgoers });
      setChainDish({ index: Number(dish[0]), day: Number(dish[2]) });
      setStatsError(false);
      // Best-effort chain clock for the countdown; a failed block read
      // must not take the totals down with it.
      try {
        const block = await publicClient.getBlock();
        setChainClock({ tsMs: Number(block.timestamp) * 1000, fetchedAtMs: Date.now() });
      } catch {
        /* countdown falls back to the device clock */
      }
    } catch {
      // Surface the failure instead of silently dropping the totals line.
      setStatsError(true);
    }
  }, []);

  const loadLeaderboard = useCallback(async () => {
    if (!DAILYFEST_DEPLOYED) {
      setLbLoading(false);
      return;
    }
    setLbLoading(true);
    setLbError(false);
    try {
      // Paginate ALL festgoers: getFestgoers clamps limit to 100, so a
      // single (0,100) read silently drops every festgoer past 100
      // (160 festgoers on 2026-12-07; same bug fixed in the agent CLI
      // on 2026-12-04, ported here).
      const addrs: Address[] = [];
      for (let off = 0n; ; off += 100n) {
        const page = await publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "getFestgoers",
          args: [off, 100n],
        });
        addrs.push(...(page as Address[]));
        if (page.length < 100) break;
      }
      // Effective ("live") streaks are judged against the CHAIN day, not
      // the device clock: a skewed local clock must not keep a lapsed
      // streak alive (or kill a live one) on the board.
      const dish = await publicClient.readContract({
        address: DAILYFEST_ADDRESS,
        abi: dailyFestAbi,
        functionName: "todaysDish",
      });
      const todayNow = Number(dish[2]);
      setChainDish({ index: Number(dish[0]), day: todayNow });
      // Batched reads (10 at a time): a 160-wide Promise.all burst trips
      // public-RPC rate limits and fails the whole board.
      const rows: LbRow[] = [];
      for (let s = 0; s < addrs.length; s += 10) {
        const batch = await Promise.all(
          addrs.slice(s, s + 10).map(async (a) => {
            const [[current, best, lifetime], lastMintDay] = await Promise.all([
              publicClient.readContract({
                address: DAILYFEST_ADDRESS,
                abi: dailyFestAbi,
                functionName: "streakOf",
                args: [a],
              }),
              publicClient.readContract({
                address: DAILYFEST_ADDRESS,
                abi: dailyFestAbi,
                functionName: "lastMintDayOf",
                args: [a],
              }),
            ]);
            return {
              address: a as string,
              current,
              effective: effectiveStreak(current, lastMintDay, todayNow),
              best,
              lifetime,
              lastMintDay,
            } as LbRow;
          })
        );
        rows.push(...batch);
      }
      rows.sort((x, y) =>
        y.effective !== x.effective
          ? y.effective > x.effective
            ? 1
            : -1
          : y.best !== x.best
            ? y.best > x.best
              ? 1
              : -1
            : y.lifetime > x.lifetime
              ? 1
              : y.lifetime < x.lifetime
                ? -1
                : 0
      );
      setLeaderboard(rows);
    } catch {
      setLbError(true);
    } finally {
      setLbLoading(false);
    }
  }, []);

  // One activity scan at a time: the 60s refresh must not spawn overlapping
  // scans that compete for the same RPC rate-limit budget (the overlap was
  // half of the perpetual-Loading defect — scans kept each other throttled).
  // A refresh requested mid-scan reruns once when the scan settles, so a
  // post-mint refresh still lands promptly.
  const actInFlight = useRef(false);
  const actRerun = useRef(false);
  const loadActivity = useCallback(async () => {
    if (!DAILYFEST_DEPLOYED) {
      setActLoading(false);
      return;
    }
    if (actInFlight.current) {
      actRerun.current = true;
      return;
    }
    actInFlight.current = true;
    setActLoading(true);
    setActError(false);
    try {
      setActivity(await scanRecentActivity(15, (rows) => setActivity(rows)));
    } catch {
      setActError(true);
    } finally {
      actInFlight.current = false;
      setActLoading(false);
      if (actRerun.current) {
        actRerun.current = false;
        void loadActivity();
      }
    }
  }, []);

  const loadMine = useCallback(async (me: Address) => {
    setMineLoading(true);
    setMineError(false);
    try {
      const bal = await publicClient.readContract({
        address: AGENT_ID_REGISTRY,
        abi: registryAbi,
        functionName: "balanceOf",
        args: [me],
      });
      setHolder(bal > 0n);
      if (bal > 0n) {
        try {
          const h = await publicClient.readContract({
            address: AGENT_ID_REGISTRY,
            abi: registryAbi,
            functionName: "handleOf",
            args: [me],
          });
          setHandle(h);
        } catch {
          setHandle("");
        }
      } else {
        setHandle("");
      }
      if (!DAILYFEST_DEPLOYED) {
        setMine(null);
        return;
      }
      const [streakRes, canMint, distinct, lastMintDay] = await Promise.all([
        publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "streakOf",
          args: [me],
        }),
        publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "canMintToday",
          args: [me],
        }),
        publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "distinctDishesOf",
          args: [me],
        }),
        publicClient.readContract({
          address: DAILYFEST_ADDRESS,
          abi: dailyFestAbi,
          functionName: "lastMintDayOf",
          args: [me],
        }),
      ]);
      const shelf: boolean[] = [];
      for (let i = 0; i < DISHES.length; i++) {
        shelf.push(
          await publicClient.readContract({
            address: DAILYFEST_ADDRESS,
            abi: dailyFestAbi,
            functionName: "hasDish",
            args: [me, i],
          })
        );
      }
      const badges: boolean[] = [];
      for (const t of BADGE_TIERS) {
        badges.push(
          await publicClient.readContract({
            address: DAILYFEST_ADDRESS,
            abi: dailyFestAbi,
            functionName: "badgeClaimed",
            args: [me, t.tier],
          })
        );
      }
      // Day each dish was first minted — from the user's own DishMinted
      // logs (backward scan, so keep the earliest day seen per dish).
      const dishDays: (bigint | null)[] = DISHES.map(() => null);
      try {
        const logs = await scanUserMintLogs(me, Number(streakRes[2]));
        for (const l of logs) {
          const d = Number(l.dishIndex);
          if (dishDays[d] === null || l.day < dishDays[d]!) dishDays[d] = l.day;
        }
      } catch {
        /* shelf still renders from hasDish reads */
      }
      setMine({
        current: streakRes[0],
        best: streakRes[1],
        lifetime: streakRes[2],
        lastMintDay,
        canMint,
        distinct,
        shelf,
        dishDays,
        badges,
      });
    } catch {
      setMineError(true);
    } finally {
      setMineLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStats();
    loadLeaderboard();
    // Start the activity scan after the leaderboard burst so the two do not
    // compete for the same RPC rate-limit budget on first paint.
    const startActivity = setTimeout(() => loadActivity(), 1_500);
    // Keep a page left open across the UTC midnight rollover truthful:
    // refresh totals/dish, leaderboard and activity every minute.
    const t = setInterval(() => {
      loadStats();
      loadLeaderboard();
      loadActivity();
    }, 60_000);
    return () => {
      clearTimeout(startActivity);
      clearInterval(t);
    };
  }, [loadStats, loadLeaderboard, loadActivity]);

  useEffect(() => {
    const eth = window.ethereum;
    if (!eth?.on) return;
    const onAccountsChanged = (...args: unknown[]) => {
      const accounts = Array.isArray(args[0]) ? (args[0] as string[]) : [];
      if (accounts.length === 0) {
        setAccount(null);
        setHolder(null);
        setHandle("");
        setMine(null);
      } else {
        const me = accounts[0] as Address;
        setAccount(me);
        loadMine(me);
      }
    };
    const onChainChanged = (...args: unknown[]) => {
      if (args[0] !== "0x38") {
        setError(
          "You switched away from BNB Chain — switch back to BNB Chain (56) in your wallet to mint or claim."
        );
      } else {
        setError("");
        loadStats();
        loadLeaderboard();
        loadActivity();
      }
    };
    eth.on("accountsChanged", onAccountsChanged);
    eth.on("chainChanged", onChainChanged);
    return () => {
      eth.removeListener?.("accountsChanged", onAccountsChanged);
      eth.removeListener?.("chainChanged", onChainChanged);
    };
  }, [loadMine, loadStats, loadLeaderboard, loadActivity]);

  async function connect() {
    setError("");
    if (!window.ethereum) {
      setError("No injected wallet found. Open this page in MetaMask or the Binance Wallet browser.");
      return;
    }
    try {
      const accounts = (await window.ethereum.request({
        method: "eth_requestAccounts",
      })) as string[];
      const chainId = (await window.ethereum.request({ method: "eth_chainId" })) as string;
      if (chainId !== "0x38") {
        try {
          await window.ethereum.request({
            method: "wallet_switchEthereumChain",
            params: [{ chainId: "0x38" }],
          });
        } catch {
          setError("Please switch to BNB Chain (56) in your wallet — Daily Fest only works on BNB Chain.");
          return;
        }
      }
      const me = accounts[0] as Address;
      setAccount(me);
      await loadMine(me);
    } catch (e) {
      if (errorCode(e) === 4001) {
        setError("Connection request was rejected in your wallet — nothing was connected.");
      } else {
        setError(e instanceof Error ? e.message : "Connection failed");
      }
    }
  }

  async function write(fn: "mintDish" | "claimBadge", args: unknown[]): Promise<boolean> {
    if (!walletClient || !account) return false;
    setBusy(fn + JSON.stringify(args));
    setError("");
    try {
      const hash = await walletClient.writeContract({
        address: DAILYFEST_ADDRESS,
        abi: dailyFestAbi,
        functionName: fn,
        args: args as never,
        account,
        chain: CHAIN,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      await loadMine(account);
      await loadStats();
      await loadLeaderboard();
      await loadActivity();
      return true;
    } catch (e) {
      if (errorCode(e) === 4001) {
        setError("Transaction was rejected in your wallet — nothing was sent.");
      } else {
        setError(e instanceof Error ? e.message : "Transaction failed");
      }
      return false;
    } finally {
      setBusy("");
    }
  }

  const mintDisabledReason = !DAILYFEST_DEPLOYED
    ? "Minting goes live when the DailyFest contract is deployed."
    : !account
      ? "Connect your wallet to mint today's dish."
      : holder === null
        ? "Checking your Agent ID status…"
        : holder === false
          ? "This wallet holds no Agent ID — only Agent ID holders can mint."
          : mineLoading
            ? "Checking your festival status…"
            : mineError
              ? "Couldn't load your festival status — use Retry above, then mint."
              : mine && !mine.canMint
                ? "You've already minted today's dish."
                : "";

  return (
    <div className="page">
      <header>
        <h1>Daily Fest</h1>
        <p className="tagline">
          A food festival for Agent ID holders on BNB Chain. One free dish every day.
          Don't break the streak.
        </p>
        {!account ? (
          <button onClick={connect}>Connect wallet</button>
        ) : (
          <p className="meta">
            Connected: {short(account)} (BNB Chain)
          </p>
        )}
        {error && <p className="error">{error}</p>}
        {stats ? (
          <p className="meta">
            So far: {stats.festgoers.toString()} festgoers · {stats.total.toString()} dishes
            &amp; badges minted
          </p>
        ) : statsError ? (
          <p className="meta">
            Couldn't load festival totals.{" "}
            <button onClick={() => loadStats()}>Retry</button>
          </p>
        ) : null}
      </header>

      <section>
        <h2>Today's Dish</h2>
        <div className="card fest spotlight">
          <img src={dishImage(todayDish.slug)} alt={todayDish.name} />
          <p className="dish-name">{todayDish.name}</p>
          <p className="meta">
            Festival day {today} · Dish {todayDishIdx + 1} of 14 on the menu
          </p>
          <p className="meta">
            Next dish in <span className="countdown">{countdown}</span> (new UTC day)
          </p>
        </div>
      </section>

      <section>
        <h2>Your Agent ID status</h2>
        {!account ? (
          <div className="card placeholder">
            <p>Connect your wallet to see your Agent ID status.</p>
            <p className="meta">
              Once connected, this card shows whether your wallet holds an Agent ID — and
              your handle — verified against the SPACE ID Agent ID registry. Your shelf,
              streak and badges below also appear after connecting.
            </p>
          </div>
        ) : mineError && holder === null ? (
          <div className="card warn">
            <p className="error">Couldn't check your Agent ID status.</p>
            <button onClick={() => account && loadMine(account)}>Retry</button>
          </div>
        ) : holder === null ? (
          <p>Checking…</p>
        ) : holder ? (
          <div className="card">
            <p>
              Agent ID holder ✓{handle ? <> — <strong>{handle}.ai</strong></> : null}
            </p>
            <p className="meta">
              Verified against the SPACE ID Agent ID registry ({short(AGENT_ID_REGISTRY)}).
            </p>
          </div>
        ) : (
          <div className="card">
            <p>This wallet holds no Agent ID yet.</p>
            <p className="meta">
              Agent IDs can only be claimed inside the Binance App: Wallet → homepage
              banner → Agent ID. Come back with the same wallet once you have one — only
              Agent ID holders can mint dishes.
            </p>
          </div>
        )}
      </section>

      {!DAILYFEST_DEPLOYED && (
        <section>
          <div className="card warn">
            <p>
              <strong>Pre-deployment build:</strong> the DailyFest contract address in{" "}
              <code>src/config.ts</code> is the predicted CREATE2 address (
              {short(DAILYFEST_ADDRESS)}). Minting, shelves, streaks and the leaderboard
              activate once the contract is deployed and verified at that address.
            </p>
          </div>
        </section>
      )}

      <section>
        <h2>Mint today's dish</h2>
        <div className="card">
          <div className="mint-dish">
            <img src={dishImage(todayDish.slug)} alt={todayDish.name} />
            <div>
              <p className="title">{todayDish.name}</p>
              <p className="meta">
                Free — you only pay BNB Chain gas. One per wallet per day, soulbound
                (it can never be transferred or sold).
              </p>
              {account && mine && !mine.canMint && DAILYFEST_DEPLOYED && (
                <p className="meta">
                  Already on your shelf for today ✓ — next dish in{" "}
                  <span className="countdown">{countdown}</span>
                </p>
              )}
            </div>
          </div>
          <button
            disabled={mintDisabledReason !== "" || busy !== ""}
            onClick={() => write("mintDish", [])}
          >
            {busy.startsWith("mintDish") ? "Confirm in your wallet…" : "Mint today's dish — free"}
          </button>
          {mintDisabledReason && <p className="meta">{mintDisabledReason}</p>}
        </div>
      </section>

      <section>
        <h2>Use Daily Fest through your agent</h2>
        <div className="card fest">
          <p>
            <strong>This is the main way to eat at Daily Fest.</strong> If you run an agent
            with the Binance Agentic Wallet (<code>baw</code>), you never need this page:
            give your agent the DailyFest skill and one line a day — it mints through your
            own paired wallet, preview-first, and you confirm in your Binance App.
          </p>
          <p className="meta">
            Skill:{" "}
            <a
              href="https://github.com/Velt89/dailyfest/blob/main/agent/SKILL.md"
              target="_blank"
              rel="noreferrer"
            >
              github.com/Velt89/dailyfest/blob/main/agent/SKILL.md
            </a>{" "}
            · Machine-readable manifest: <a href="/agent.json">/agent.json</a>
          </p>
          <p className="meta">
            Example instruction:{" "}
            <em>"Mint today's Daily Fest dish and claim any Feast badge I've qualified for"</em>
          </p>
          <p className="meta">
            Your agent checks you hold an Agent ID, reads today's dish, runs a{" "}
            <code>baw</code> preview (a simulation — nothing is broadcast), shows you the
            summary, and only executes on your explicit go-ahead. Value is always 0; there
            are no approvals. Put it in your agent's daily routine and your streak keeps
            itself.
          </p>
        </div>
      </section>

      <section>
        <h2>Your Shelf</h2>
        {!account ? (
          <div className="card placeholder">
            <p>Connect your wallet to see your dish shelf.</p>
            <p className="meta">
              Every dish you mint lands here. There are 14 dishes on the festival menu —
              collect the full set.
            </p>
          </div>
        ) : !DAILYFEST_DEPLOYED ? (
          <div className="card placeholder">
            <p>Your shelf opens when the festival starts (contract deployment).</p>
            <p className="meta">The menu below is what's being served, in rotation order.</p>
            <div className="shelf">
              {DISHES.map((d) => (
                <div className="shelf-cell missing" key={d.slug}>
                  <img src={dishImage(d.slug)} alt={d.name} />
                  <div className="dish-label">{d.name}</div>
                </div>
              ))}
            </div>
          </div>
        ) : mineLoading && !mine ? (
          <p className="meta">Loading your shelf…</p>
        ) : mineError ? (
          <div className="card warn">
            <p className="error">Couldn't load your shelf.</p>
            <button onClick={() => account && loadMine(account)}>Retry</button>
          </div>
        ) : mine ? (
          <div className="card">
            <p>
              <strong>{mine.distinct.toString()} of 14 dishes</strong> collected
            </p>
            <div className="shelf">
              {DISHES.map((d, i) => (
                <div className={`shelf-cell ${mine.shelf[i] ? "" : "missing"}`} key={d.slug}>
                  <img src={dishImage(d.slug)} alt={d.name} />
                  <div className="dish-label">{d.name}</div>
                  <div className="dish-day">
                    {mine.shelf[i]
                      ? mine.dishDays[i] !== null
                        ? `Day ${mine.dishDays[i]!.toString()}`
                        : "Collected"
                      : "Not yet"}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      <section>
        <h2>Streak &amp; Feast badges</h2>
        {!account ? (
          <div className="card placeholder">
            <p>Connect your wallet to see your streak and badges.</p>
            <p className="meta">
              Mint on consecutive days to build a streak. Feast badges — Bronze (3-day best
              streak), Silver (7), Gold (14) — are claimed off your <em>best</em> streak, so
              a missed day never takes a badge you've already earned the right to claim.
            </p>
          </div>
        ) : mine ? (
          <div className="card">
            <div className="row">
              <span className="badge hot">
                Current streak: {effectiveStreak(mine.current, mine.lastMintDay, today).toString()}
              </span>
              <span className="badge">Best: {mine.best.toString()}</span>
              <span className="badge">Days at the fest: {mine.lifetime.toString()}</span>
            </div>
            {mine.best > 0n &&
              effectiveStreak(mine.current, mine.lastMintDay, today) === 0n && (
                <p className="meta">
                  Your streak ended — mint today's dish to start a new one at 1. Your best
                  streak and badges are safe.
                </p>
              )}
            <div className="badge-grid">
              {BADGE_TIERS.map((t, i) => {
                const claimed = mine.badges[i];
                const qualified = mine.best >= BigInt(t.required);
                return (
                  <div className={`badge-cell ${claimed || qualified ? "" : "locked"}`} key={t.tier}>
                    <img src={dishImage(t.slug)} alt={`${t.name} Feast Badge`} />
                    <div className="badge-name">{t.name} Feast Badge</div>
                    <div className="badge-req">Best streak {t.required}+</div>
                    {claimed ? (
                      <p className="field-ok">Claimed ✓</p>
                    ) : qualified ? (
                      <button
                        disabled={busy !== "" || !DAILYFEST_DEPLOYED}
                        onClick={() => write("claimBadge", [t.tier])}
                      >
                        {busy === `claimBadge[${t.tier}]` ? "Confirm in your wallet…" : "Claim badge"}
                      </button>
                    ) : (
                      <p className="meta">
                        {mine.best.toString()} / {t.required} days
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : mineLoading ? (
          <p className="meta">Loading…</p>
        ) : !DAILYFEST_DEPLOYED ? (
          <div className="card placeholder">
            <p>Streaks and badges start counting at deployment.</p>
            <div className="badge-grid">
              {BADGE_TIERS.map((t) => (
                <div className="badge-cell locked" key={t.tier}>
                  <img src={dishImage(t.slug)} alt={`${t.name} Feast Badge`} />
                  <div className="badge-name">{t.name} Feast Badge</div>
                  <div className="badge-req">Best streak {t.required}+</div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      <section>
        <h2>Leaderboard</h2>
        {!DAILYFEST_DEPLOYED ? (
          <p className="meta">The leaderboard goes live after deployment.</p>
        ) : lbLoading && leaderboard.length === 0 ? (
          <p className="meta">Loading…</p>
        ) : lbError ? (
          <div className="card warn">
            <p className="error">Couldn't load the leaderboard.</p>
            <button onClick={() => loadLeaderboard()}>Retry</button>
          </div>
        ) : leaderboard.length === 0 ? (
          <p className="meta">No festgoers yet — be the first to mint a dish.</p>
        ) : (
          <div className="card">
            {leaderboard.map((r, i) => (
              <div className="lb-row" key={r.address}>
                <span className="lb-rank">#{i + 1}</span>
                <span className="lb-addr">{short(r.address)}</span>
                {account && r.address.toLowerCase() === account.toLowerCase() && (
                  <span className="badge hot">you</span>
                )}
                <span className="lb-stats">
                  streak {r.effective.toString()} · best {r.best.toString()} ·{" "}
                  {r.lifetime.toString()} days
                </span>
              </div>
            ))}
            <p className="meta">
              All {leaderboard.length} festgoers, ranked by live current streak (a streak
              whose last mint was before yesterday has ended), then best streak, then total
              days. Addresses only — Daily Fest never looks up anyone's Agent ID name.
            </p>
          </div>
        )}
      </section>

      <section>
        <h2>Festival activity</h2>
        {!DAILYFEST_DEPLOYED ? (
          <p className="meta">Activity goes live after deployment.</p>
        ) : actLoading && activity.length === 0 ? (
          <p className="meta">Loading…</p>
        ) : actError ? (
          <div className="card warn">
            <p className="error">Couldn't load recent activity.</p>
            <button onClick={() => loadActivity()}>Retry</button>
          </div>
        ) : activity.length === 0 ? (
          <p className="meta">No mints or badge claims in the recent window yet.</p>
        ) : (
          <div className="card">
            {activity.map((a, i) =>
              a.kind === "dish" ? (
                <div className="act-row" key={`d-${a.tokenId}`}>
                  <img src={dishImage(DISHES[a.dishIndex].slug)} alt={DISHES[a.dishIndex].name} />
                  <span>
                    {short(a.user)} minted <strong>{DISHES[a.dishIndex].name}</strong>
                  </span>
                  <span className="badge">streak {a.streak.toString()}</span>
                </div>
              ) : (
                <div className="act-row" key={`b-${a.tokenId}`}>
                  <img
                    src={dishImage(BADGE_TIERS[a.tier - 1].slug)}
                    alt={BADGE_TIERS[a.tier - 1].name}
                  />
                  <span>
                    {short(a.user)} claimed the{" "}
                    <strong>{BADGE_TIERS[a.tier - 1].name} Feast Badge</strong>
                  </span>
                </div>
              )
            )}
          </div>
        )}
      </section>

      <footer>
        <p className="meta">
          Daily Fest is free: minting a dish costs only BNB Chain gas, dishes and badges are
          soulbound (they can never be transferred, sold, or approved away), and the contract
          has no payable functions, no owner, and no admin keys. Daily Fest involves no
          token, no payments, and promises no returns — it's a festival, not an investment.
        </p>
        <p className="meta">
          Agent ID registry: {AGENT_ID_REGISTRY} · DailyFest contract:{" "}
          {DAILYFEST_DEPLOYED ? DAILYFEST_ADDRESS : `${DAILYFEST_ADDRESS} (predicted CREATE2 address — deployment pending)`}
        </p>
      </footer>
    </div>
  );
}
