import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  DECISIONS_FEATURE,
  DECISIONS_MODEL,
  DECISIONS_VERSION,
  DEFAULT_THRESHOLDS,
  applyDecisionsToProduct,
  buildDecisionsPayload,
  callCoffeeDecisions,
  coffeeInputHash,
  parseDecisionsAnswers,
  type CoffeeDecisionsAnswers,
} from '../scrapers/src/v2/decisions';
import { ALL_ROASTER_CONFIGS } from '../scrapers/src/roasters/configs';
import { registerRoaster } from '../shared/v2/ingestion';
import type { SourceCoffee } from '../shared/v2/types';
import { applyCorrections } from '../scripts/v2-apply-corrections.mts';
import { refreshCatalog } from '../scripts/v2-refresh.mts';
import { TestCatalogDatabase } from './helpers/v2-sqlite';

function sampleProduct(over: Partial<SourceCoffee> = {}): SourceCoffee {
  return {
    sourceProductId: 'sku-101',
    canonicalUrl: 'https://petracoffee.com/products/ethiopia-guji',
    name: 'Ethiopia Guji Natural',
    rawMetadata: {
      description: 'Single origin from Guji, Ethiopia. Light roast, washed process, great for V60 filter.',
      country: 'Ethiopia',
    },
    offers: [
      {
        sourceVariantId: 'var-1',
        label: '250g',
        weightG: 250,
        price: 550,
        compareAtPrice: null,
        currency: 'TRY',
        inStock: true,
        purchaseUrl: 'https://petracoffee.com/products/ethiopia-guji?variant=1',
      },
    ],
    visibility: 'public',
    features: [],
    ...over,
  };
}

function makeAnswers(over: Partial<CoffeeDecisionsAnswers> = {}): CoffeeDecisionsAnswers {
  return {
    product_type: {
      type: 'choice',
      choice: 'single_origin_coffee',
      confidence: 0.97,
      probabilities: { single_origin_coffee: 0.97, blend_coffee: 0.02, other_non_coffee: 0.01 },
    },
    roast_level: {
      type: 'choice',
      choice: 'light',
      confidence: 0.95,
      probabilities: { light: 0.95, unstated: 0.05 },
    },
    process_family: {
      type: 'choice',
      choice: 'washed',
      confidence: 0.96,
      probabilities: { washed: 0.96, unstated: 0.04 },
    },
    is_decaf: {
      type: 'choice',
      choice: 'unstated',
      confidence: 0.98,
      probabilities: { unstated: 0.98, decaf: 0.01, caffeinated: 0.01 },
    },
    brew_filter: { type: 'noul', noul: 0.96, confidence: 0.96 },
    brew_espresso: { type: 'noul', noul: 0.08, confidence: 0.92 },
    ...over,
  };
}

describe('Gemini Decisions API for KahveDrop', () => {
  it('builds a valid payload with all 6 closed-set questions and deterministic input hash', () => {
    const product = sampleProduct();
    const input = {
      name: product.name,
      roasterName: 'Petra Coffee',
      canonicalUrl: product.canonicalUrl,
      rawMetadata: product.rawMetadata,
    };
    const payload = buildDecisionsPayload(input);
    assert.equal(payload.model, DECISIONS_MODEL);
    assert.match(payload.input, /Title: Ethiopia Guji Natural/);
    assert.match(payload.input, /Roaster: Petra Coffee/);
    assert.equal(payload.questions.product_type.type, 'choice');
    assert.ok('unstated' in payload.questions.roast_level.criteria);
    assert.ok('unstated' in payload.questions.process_family.criteria);
    assert.ok('unstated' in payload.questions.is_decaf.criteria);
    assert.equal(payload.questions.brew_filter.type, 'noul');
    assert.equal(payload.questions.brew_espresso.type, 'noul');
    assert.equal(coffeeInputHash(input), coffeeInputHash(input));
    assert.equal(coffeeInputHash(input).length, 12);
  });

  it('tightens visibility only on high-confidence non-single-origin products and gap-fills missing attributes without overwriting parser facts', () => {
    const prod = sampleProduct({
      features: [
        {
          feature: 'roast_classification',
          value: 'medium',
          sourceType: 'RULE_INFERRED',
          confidence: null,
          version: 'v2-profile-4',
        },
      ],
    });
    const h = coffeeInputHash({ name: prod.name, canonicalUrl: prod.canonicalUrl, rawMetadata: prod.rawMetadata });
    const triage = parseDecisionsAnswers(makeAnswers(), h);
    const res = applyDecisionsToProduct(prod, triage, DEFAULT_THRESHOLDS);

    assert.equal(res.hidProduct, false);
    assert.equal(res.product.visibility, 'public');
    // Existing parser roast_classification ('medium') must NOT be overwritten
    const roasts = (res.product.features ?? []).filter((f) => f.feature === 'roast_classification');
    assert.equal(roasts.length, 1);
    assert.equal(roasts[0].value, 'medium');
    // Missing process_family & brew_compatibility ARE gap-filled
    assert.ok(res.enrichedFeatures.includes('process_family'));
    assert.ok(res.enrichedFeatures.includes('brew_compatibility'));
    assert.ok(!res.enrichedFeatures.includes('is_decaf'));
    assert.ok((res.product.features ?? []).some((f) => f.feature === DECISIONS_FEATURE && f.version === DECISIONS_VERSION));

    // High-confidence poetic blend hides a public product
    const blend = sampleProduct({ name: 'Morning Joy' });
    const blendTriage = parseDecisionsAnswers(
      makeAnswers({
        product_type: {
          type: 'choice',
          choice: 'blend_coffee',
          confidence: 0.96,
          probabilities: { blend_coffee: 0.96, single_origin_coffee: 0.02, other_non_coffee: 0.02 },
        },
      }),
      h,
    );
    const blendRes = applyDecisionsToProduct(blend, blendTriage, DEFAULT_THRESHOLDS);
    assert.equal(blendRes.hidProduct, true);
    assert.equal(blendRes.product.visibility, 'hidden');

    // Borderline blend stays public
    const borderTriage = parseDecisionsAnswers(
      makeAnswers({
        product_type: {
          type: 'choice',
          choice: 'blend_coffee',
          confidence: 0.80,
          probabilities: { blend_coffee: 0.80, single_origin_coffee: 0.15, other_non_coffee: 0.05 },
        },
      }),
      h,
    );
    const borderRes = applyDecisionsToProduct(blend, borderTriage, DEFAULT_THRESHOLDS);
    assert.equal(borderRes.hidProduct, false);
    assert.equal(borderRes.product.visibility, 'public');
  });

  it('handles HTTP 400 safety blocks fail-safely and retries 429 (Retry-After) and 503', async () => {
    const input = { name: 'Test Coffee', rawMetadata: { description: 'desc' } };
    const blocked = await callCoffeeDecisions(input, {
      apiKey: 'test-key',
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: 'safety', message: 'blocked' } }), { status: 400 }),
    });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.code, 'safety');

    let calls = 0;
    const waits: number[] = [];
    const okRes = await callCoffeeDecisions(input, {
      apiKey: 'test-key',
      sleepImpl: async (ms) => {
        waits.push(ms);
      },
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return new Response('{"error":{"message":"rate limit"}}', { status: 429, headers: { 'retry-after': '2' } });
        }
        if (calls === 2) {
          return new Response('{"error":{"message":"unavailable"}}', { status: 503 });
        }
        return Response.json({ answers: makeAnswers(), usage: { total_input_tokens: 450, total_output_tokens: 0 } });
      },
    });
    assert.equal(calls, 3);
    assert.equal(okRes.blocked, false);
    assert.equal(okRes.inputTokens, 450);
    assert.ok(waits[0] >= 2000);
  });

  it('caches decisions_triage in D1 across refreshes, respects corrections overrides, and fails safe on API errors', async () => {
    const db = new TestCatalogDatabase();
    const config = ALL_ROASTER_CONFIGS.find((c) => c.slug === 'petra')!;
    await registerRoaster(db, {
      id: config.slug,
      slug: config.slug,
      name: config.name,
      websiteUrl: config.websiteUrl,
      adapter: config.platform,
    });
    const shopifyFixture = JSON.parse(readFileSync(new URL('./fixtures/v2/shopify.json', import.meta.url), 'utf8')) as {
      products: Array<Record<string, unknown>>;
    };

    let decCalls = 0;
    const decisionsFetch: typeof fetch = async () => {
      decCalls++;
      return Response.json({
        answers: makeAnswers({
          product_type: {
            type: 'choice',
            choice: 'blend_coffee',
            confidence: 0.97,
            probabilities: { blend_coffee: 0.97, single_origin_coffee: 0.01, other_non_coffee: 0.02 },
          },
          roast_level: {
            type: 'choice',
            choice: 'medium_light',
            confidence: 0.96,
            probabilities: { medium_light: 0.96, unstated: 0.04 },
          },
        }),
        usage: { total_input_tokens: 500, total_output_tokens: 0 },
      });
    };

    // Run 1: calls Decisions API once, hides product, writes decisions_triage cache to D1
    const r1 = await refreshCatalog(db, {
      slugs: ['petra'],
      scheduledAt: '2026-01-01T00:00:00Z',
      now: () => '2026-01-01T01:00:00Z',
      source: { requestDelayMs: 0, fetch: async () => Response.json(shopifyFixture) },
      decisions: { enabled: true, apiKey: 'test-key', fetchImpl: decisionsFetch },
    });
    assert.equal(r1[0].status, 'success');
    assert.equal(decCalls, 1);
    const row1 = db.sqlite.prepare('SELECT id, slug, visibility FROM coffees LIMIT 1').get() as {
      id: string;
      slug: string;
      visibility: string;
    };
    assert.equal(row1.visibility, 'hidden');
    const cachedRow = db.sqlite
      .prepare("SELECT count(*) AS n FROM coffee_feature_values WHERE coffee_id=? AND feature='decisions_triage'")
      .get(row1.id) as { n: number };
    assert.equal(cachedRow.n, 1);

    // Run 2 (next day, unchanged product): must hit D1 cache with 0 API calls
    const r2 = await refreshCatalog(db, {
      slugs: ['petra'],
      scheduledAt: '2026-01-02T00:00:00Z',
      now: () => '2026-01-02T01:00:00Z',
      source: { requestDelayMs: 0, fetch: async () => Response.json(shopifyFixture) },
      decisions: { enabled: true, apiKey: 'test-key', fetchImpl: decisionsFetch },
    });
    assert.equal(r2[0].status, 'success');
    assert.equal(decCalls, 1);
    assert.equal((r2[0].decisions as Record<string, number>).cached, 1);
    assert.equal((r2[0].decisions as Record<string, number>).evaluated, 0);

    // Manual correction (visibility: 'public') MUST supersede Decisions hide even on Run 3
    await applyCorrections(db, [{ coffeeSlug: row1.slug, visibility: 'public' }], '2026-01-02T02:00:00Z');
    await refreshCatalog(db, {
      slugs: ['petra'],
      scheduledAt: '2026-01-03T00:00:00Z',
      now: () => '2026-01-03T01:00:00Z',
      source: { requestDelayMs: 0, fetch: async () => Response.json(shopifyFixture) },
      decisions: { enabled: true, apiKey: 'test-key', fetchImpl: decisionsFetch },
    });
    const row3 = db.sqlite.prepare('SELECT visibility, visibility_override FROM coffees WHERE id=?').get(row1.id) as {
      visibility: string;
      visibility_override: string | null;
    };
    assert.equal(row3.visibility, 'public');
    assert.equal(row3.visibility_override, 'public');

    // Run 4: Decisions API outage (HTTP 500) fails safe and still completes roaster crawl
    db.sqlite.prepare("DELETE FROM coffee_feature_values WHERE feature='decisions_triage'").run();
    const r4 = await refreshCatalog(db, {
      slugs: ['petra'],
      scheduledAt: '2026-01-04T00:00:00Z',
      now: () => '2026-01-04T01:00:00Z',
      source: { requestDelayMs: 0, fetch: async () => Response.json(shopifyFixture) },
      decisions: {
        enabled: true,
        apiKey: 'test-key',
        maxRetries: 0,
        fetchImpl: async () => new Response('boom', { status: 500 }),
      },
    });
    assert.equal(r4[0].status, 'success');
    assert.equal((r4[0].decisions as Record<string, number>).failed, 1);
    db.sqlite.close();
  });
});
