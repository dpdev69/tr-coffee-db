// Calibration benchmark for Gemini Decisions API (gemini-decision-1) on KahveDrop catalog rows.
// Reads a JSON snapshot exported once from D1 (--input /tmp/kd-staging-coffees.json) + data/corrections.json.
// Usage:
//   GEMINI_API_KEY=... npx tsx scripts/v2-benchmark-decisions.mts --input /tmp/kd-staging-coffees.json
//     [--sample 250] [--seed 20261206] [--concurrency 6] [--tpm 0] [--out /tmp/kd-decisions-bench.json] [--resume] [--dry-run]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RawMetadata } from '../shared/v2/types';
import {
  DECISIONS_MODEL,
  DECISIONS_RATE_PER_M,
  DECISIONS_VERSION,
  DEFAULT_THRESHOLDS,
  callCoffeeDecisions,
  coffeeInputHash,
  parseDecisionsAnswers,
  shouldHideProduct,
  type DecisionsProductInput,
  type DecisionsTriage,
} from '../scrapers/src/v2/decisions';

interface ExportedCoffee {
  id: string;
  slug: string;
  name: string;
  roaster_id: string;
  roaster_name: string;
  canonical_url: string;
  visibility: 'public' | 'hidden' | 'unclassified';
  visibility_override: 'public' | 'hidden' | null;
  raw_metadata_json: string;
  features: Record<string, unknown>;
}

interface CorrectionEntry {
  coffeeSlug: string;
  visibility?: 'public' | 'hidden';
  features?: Record<string, unknown>;
}

interface BenchRecord {
  id: string;
  slug: string;
  h: string;
  name: string;
  roaster: string;
  visibility: 'public' | 'hidden' | 'unclassified';
  isManualHide: boolean;
  ms: number;
  blocked: boolean;
  error?: string;
  inputTokens: number;
  triage: DecisionsTriage | null;
  stored: {
    roast: string | null;
    process: string[];
    decaf: boolean | null;
    brew: string[];
  };
}

const argv = process.argv.slice(2);
const hasFlag = (flag: string) => argv.includes(flag);
const getFlag = (flag: string, def: string) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : def;
};
const numFlag = (flag: string, def: number) => {
  const v = Number(getFlag(flag, String(def)));
  return Number.isFinite(v) ? v : def;
};

const INPUT = getFlag('--input', '/tmp/kd-staging-coffees.json');
const SAMPLE = numFlag('--sample', 250);
const SEED = numFlag('--seed', 20261206);
const CONCURRENCY = Math.max(1, numFlag('--concurrency', 6));
const TPM = Math.max(0, numFlag('--tpm', 0));
const OUT = getFlag('--out', '/tmp/kd-decisions-bench.json');
const RESUME = hasFlag('--resume');
const DRY = hasFlag('--dry-run');

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function stratifiedSample(all: ExportedCoffee[], manualHideSlugs: Set<string>, n: number, seed: number): ExportedCoffee[] {
  if (!n || n <= 0 || n >= all.length) return all;
  const rng = mulberry32(seed);
  const manual = all.filter((c) => manualHideSlugs.has(c.slug));
  const manualIds = new Set(manual.map((c) => c.id));
  const pub = shuffle(
    all.filter((c) => c.visibility === 'public' && !manualIds.has(c.id)),
    rng,
  );
  const hid = shuffle(
    all.filter((c) => c.visibility === 'hidden' && !manualIds.has(c.id)),
    rng,
  );
  const remaining = Math.max(0, n - manual.length);
  const wantHid = Math.min(hid.length, Math.round(remaining * 0.28));
  const wantPub = Math.min(pub.length, remaining - wantHid);
  return [...manual, ...pub.slice(0, wantPub), ...hid.slice(0, wantHid)];
}

const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : '0.0%');
const percentile = (arr: number[], p: number) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

function parseStored(row: ExportedCoffee, meta: RawMetadata) {
  const f = row.features ?? {};
  const roast =
    typeof f.roast_classification === 'string'
      ? f.roast_classification
      : typeof meta.roast === 'string' && meta.roast
        ? meta.roast
        : null;
  const process = Array.isArray(f.process_family)
    ? f.process_family.map(String)
    : typeof f.process_family === 'string'
      ? [f.process_family]
      : [];
  const decaf = typeof f.is_decaf === 'boolean' ? f.is_decaf : typeof meta.decaf === 'boolean' ? meta.decaf : null;
  const brew = Array.isArray(f.brew_compatibility) ? f.brew_compatibility.map(String) : [];
  return { roast, process, decaf, brew };
}

function printReport(records: BenchRecord[], poolSize: number) {
  const valid = records.filter((r) => !r.blocked && !r.error && r.triage);
  const blocked = records.filter((r) => r.blocked).length;
  const failed = records.filter((r) => r.error).length;
  const tokens = records.reduce((s, r) => s + r.inputTokens, 0);
  const lats = records.map((r) => r.ms).filter(Number.isFinite);
  const meanLat = lats.length ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length) : 0;

  console.log('\n================ KAHVEDROP DECISIONS BENCHMARK ================');
  console.log(`Model: ${DECISIONS_MODEL} (${DECISIONS_VERSION}) | Pool: ${poolSize} | Sample: ${records.length}`);
  console.log(`Evaluated: ${valid.length} ok, ${blocked} blocked, ${failed} failed`);
  console.log(`Latency: p50=${percentile(lats, 0.5)}ms, p90=${percentile(lats, 0.9)}ms, mean=${meanLat}ms`);
  console.log(
    `Tokens: ${tokens.toLocaleString()} input (avg ${valid.length ? Math.round(tokens / valid.length) : 0}/coffee), 0 output | Est. paid cost: $${((tokens / 1e6) * DECISIONS_RATE_PER_M).toFixed(4)} ($${valid.length ? (((tokens / 1e6) * DECISIONS_RATE_PER_M) / valid.length).toFixed(5) : '0'}/coffee)`,
  );

  // 1. Manual corrections recall
  const manual = valid.filter((r) => r.isManualHide);
  console.log(`\n--- Manual Hide Recall (data/corrections.json: ${manual.length}) ---`);
  for (const r of manual) {
    const t = r.triage!;
    const pSingle = Number(t.probabilities.single_origin_coffee ?? 0).toFixed(2);
    const hiddenAtDefault = shouldHideProduct(t, DEFAULT_THRESHOLDS);
    console.log(
      `- ${r.slug} | ${r.roaster} — ${r.name} | type=${t.product_type} (conf=${t.product_type_confidence.toFixed(2)}, pSingle=${pSingle}) | autoHide@0.90=${hiddenAtDefault}`,
    );
  }

  // 2. Public vs Hidden breakdown by product_type
  const pub = valid.filter((r) => r.visibility === 'public' && !r.isManualHide);
  const hid = valid.filter((r) => r.visibility === 'hidden' && !r.isManualHide);
  const tally = (rows: BenchRecord[]) =>
    rows.reduce<Record<string, number>>((acc, r) => {
      const k = r.triage!.product_type;
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {});
  console.log('\n--- Product Type Distribution ---');
  console.log(`Public (${pub.length}):`, JSON.stringify(tally(pub)));
  console.log(`Hidden (${hid.length}):`, JSON.stringify(tally(hid)));

  // 3. Threshold sweep on public catalog
  console.log('\n--- Public Catalog Hide Threshold Sweep (singleOriginMax=0.05) ---');
  console.log('hideMin | public_flagged | %public | manual_hides_caught');
  for (const hideMin of [0.8, 0.85, 0.9, 0.95, 0.98]) {
    const th = { ...DEFAULT_THRESHOLDS, hideMin };
    const pubFlagged = pub.filter((r) => shouldHideProduct(r.triage!, th)).length;
    const manCaught = manual.filter((r) => shouldHideProduct(r.triage!, th)).length;
    console.log(
      `${hideMin.toFixed(2).padEnd(7)} | ${String(pubFlagged).padStart(14)} | ${pct(pubFlagged, pub.length).padStart(7)} | ${manCaught}/${manual.length} (${pct(manCaught, manual.length)})`,
    );
  }

  // Concrete list of currently public items flagged as non-single-origin at hideMin=0.85
  const flaggedPub = pub
    .filter((r) => shouldHideProduct(r.triage!, { ...DEFAULT_THRESHOLDS, hideMin: 0.85 }))
    .sort((a, b) => b.triage!.product_type_confidence - a.triage!.product_type_confidence);
  console.log(`\n--- Currently PUBLIC Coffees Flagged as Non-Single-Origin (hideMin>=0.85: ${flaggedPub.length}) ---`);
  for (const r of flaggedPub.slice(0, 35)) {
    const t = r.triage!;
    console.log(
      `- ${r.slug} | ${r.roaster} — ${r.name} | type=${t.product_type} (conf=${t.product_type_confidence.toFixed(2)}, pSingle=${Number(t.probabilities.single_origin_coffee ?? 0).toFixed(2)})`,
    );
  }

  // Hidden coffees Decisions thinks are single_origin_coffee (potential regex false negatives)
  const rescuedHid = hid
    .filter((r) => r.triage!.product_type === 'single_origin_coffee' && r.triage!.product_type_confidence >= 0.85)
    .sort((a, b) => b.triage!.product_type_confidence - a.triage!.product_type_confidence);
  console.log(`\n--- Currently HIDDEN Coffees Flagged as Single-Origin (conf>=0.85: ${rescuedHid.length}) ---`);
  for (const r of rescuedHid.slice(0, 20)) {
    const t = r.triage!;
    console.log(`- ${r.slug} | ${r.roaster} — ${r.name} | conf=${t.product_type_confidence.toFixed(2)}`);
  }

  // 4. Attribute agreement & gap-fill sweep (on public coffees)
  console.log('\n--- Attribute Agreement & Gap-Fill Sweep (public coffees) ---');
  for (const attrMin of [0.8, 0.85, 0.9, 0.95]) {
    let roastBoth = 0,
      roastAgree = 0,
      roastFill = 0;
    let procBoth = 0,
      procAgree = 0,
      procFill = 0;
    let decafFill = 0;
    let brewFill = 0;
    for (const r of pub) {
      const t = r.triage!;
      if (t.roast_level !== 'unstated' && t.roast_confidence >= attrMin) {
        if (r.stored.roast) {
          roastBoth++;
          if (r.stored.roast === t.roast_level) roastAgree++;
        } else {
          roastFill++;
        }
      }
      if (t.process_family !== 'unstated' && t.process_confidence >= attrMin) {
        if (r.stored.process.length) {
          procBoth++;
          if (r.stored.process.includes(t.process_family)) procAgree++;
        } else {
          procFill++;
        }
      }
      if (t.is_decaf === 'decaf' && t.decaf_confidence >= attrMin && r.stored.decaf !== true) {
        decafFill++;
      }
      if (!r.stored.brew.length && (t.brew_filter_p >= attrMin || t.brew_espresso_p >= attrMin)) {
        brewFill++;
      }
    }
    console.log(
      `attrMin=${attrMin.toFixed(2)} | roast: agree ${roastAgree}/${roastBoth} (${pct(roastAgree, roastBoth)}), fill +${roastFill} | process: agree ${procAgree}/${procBoth} (${pct(procAgree, procBoth)}), fill +${procFill} | decaf fill +${decafFill} | brew fill +${brewFill}`,
    );
  }
}

async function main() {
  const all = JSON.parse(readFileSync(resolve(INPUT), 'utf8')) as ExportedCoffee[];
  const corrections = JSON.parse(readFileSync(resolve('data/corrections.json'), 'utf8')) as CorrectionEntry[];
  const manualHideSlugs = new Set(corrections.filter((c) => c.visibility === 'hidden').map((c) => c.coffeeSlug));

  const picked = stratifiedSample(all, manualHideSlugs, SAMPLE, SEED);
  const counts = {
    manualHide: picked.filter((c) => manualHideSlugs.has(c.slug)).length,
    public: picked.filter((c) => c.visibility === 'public' && !manualHideSlugs.has(c.slug)).length,
    hidden: picked.filter((c) => c.visibility === 'hidden' && !manualHideSlugs.has(c.slug)).length,
  };
  console.log(
    `v2-benchmark-decisions: pool=${all.length}, selected=${picked.length} (${JSON.stringify(counts)}), concurrency=${CONCURRENCY}, tpm=${TPM || 'auto'}`,
  );

  if (DRY) {
    console.log('dry-run: first 5:', picked.slice(0, 5).map((c) => `${c.slug} (${c.visibility})`).join(', '));
    return;
  }

  const existing = new Map<string, BenchRecord>();
  if (RESUME && existsSync(OUT)) {
    try {
      const prev = JSON.parse(readFileSync(OUT, 'utf8')) as { records?: BenchRecord[] };
      for (const r of prev.records ?? []) existing.set(`${r.id}|${r.h}`, r);
      console.log(`resume: loaded ${existing.size} cached records from ${OUT}`);
    } catch {
      /* ignore corrupt cache */
    }
  }

  const records: BenchRecord[] = [];
  const toRun: Array<{ row: ExportedCoffee; meta: RawMetadata; input: DecisionsProductInput; h: string }> = [];
  for (const row of picked) {
    const meta = JSON.parse(row.raw_metadata_json || '{}') as RawMetadata;
    const input: DecisionsProductInput = {
      name: row.name,
      roasterName: row.roaster_name,
      canonicalUrl: row.canonical_url,
      rawMetadata: meta,
    };
    const h = coffeeInputHash(input);
    const hit = existing.get(`${row.id}|${h}`);
    if (hit) records.push(hit);
    else toRun.push({ row, meta, input, h });
  }

  let savedAt = records.length;
  const save = () => {
    writeFileSync(
      OUT,
      JSON.stringify({ generated: new Date().toISOString(), model: DECISIONS_MODEL, version: DECISIONS_VERSION, records }, null, 1),
    );
  };

  let cursor = 0;
  let retries429 = 0;
  let tpmLimit = TPM;
  let totalTokens = 0;
  const ledger: Array<{ t: number; n: number }> = [];
  let paceChain = Promise.resolve();
  const acquireTokens = async (tokens: number) => {
    if (!tpmLimit) return;
    let release!: () => void;
    const prev = paceChain;
    paceChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      while (true) {
        const now = Date.now();
        while (ledger.length && now - ledger[0].t >= 60_000) ledger.shift();
        const used = ledger.reduce((s, e) => s + e.n, 0);
        if (used + tokens <= tpmLimit || ledger.length === 0) {
          ledger.push({ t: now, n: tokens });
          return;
        }
        await new Promise((r) => setTimeout(r, Math.min(5000, Math.max(200, 60_000 - (now - ledger[0].t) + 100))));
      }
    } finally {
      release();
    }
  };

  const worker = async () => {
    while (cursor < toRun.length) {
      const item = toRun[cursor++];
      if (tpmLimit) await acquireTokens(1200);
      try {
        const res = await callCoffeeDecisions(item.input, {
          onRetry: (info) => {
            if (info.status === 429) {
              retries429++;
              if (!tpmLimit) tpmLimit = totalTokens > 250_000 ? 750_000 : 42_000;
            }
            console.log(`  retry #${info.attempt} status=${info.status} wait=${info.waitMs}ms`);
          },
        });
        totalTokens += res.inputTokens;
        records.push({
          id: item.row.id,
          slug: item.row.slug,
          h: item.h,
          name: item.row.name,
          roaster: item.row.roaster_name,
          visibility: item.row.visibility,
          isManualHide: manualHideSlugs.has(item.row.slug),
          ms: res.ms,
          blocked: res.blocked,
          inputTokens: res.inputTokens,
          triage: !res.blocked && res.answers ? parseDecisionsAnswers(res.answers, item.h) : null,
          stored: parseStored(item.row, item.meta),
        });
      } catch (err) {
        records.push({
          id: item.row.id,
          slug: item.row.slug,
          h: item.h,
          name: item.row.name,
          roaster: item.row.roaster_name,
          visibility: item.row.visibility,
          isManualHide: manualHideSlugs.has(item.row.slug),
          ms: 0,
          blocked: false,
          error: err instanceof Error ? err.message : String(err),
          inputTokens: 0,
          triage: null,
          stored: parseStored(item.row, item.meta),
        });
      }
      if (records.length - savedAt >= 15) {
        savedAt = records.length;
        save();
        console.log(`  progress: ${records.length}/${picked.length} (${retries429} 429-retries)`);
      }
    }
  };

  if (toRun.length) {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toRun.length) }, worker));
    save();
  }

  printReport(records, all.length);
}

main().catch((err) => {
  console.error('v2-benchmark-decisions:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
