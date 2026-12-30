import type { SizeTier } from "@shared/schema";
import type { MovementFees } from "@shared/movements";
import type { TrainingFees } from "@shared/payouts";
import { REGION_CURRENCY, type PricingRegion, type SupportedCurrency } from "./currency";

// Approved Standard Plan prices (Gary, "Jesus Journey Pricing" sheet, October 6, 2026).
// Whole currency units. Canada and International are CAD; USA is USD; UK is GBP;
// Europe (Eurozone) is EUR. Each column is set directly, not converted.
// Ranges are total adults 16+ (attendance 16+ plus 50%), matching the public site.
export const PRICING_TIERS: Record<
  SizeTier,
  { label: string; min: number; max: number | null; prices: Record<PricingRegion, number> }
> = {
  upto_200:   { label: "200 members or less (16+)", min: 1,    max: 200,  prices: { canada: 499,  usa: 499,  uk: 249, europe: 309, international: 499 } },
  r201_400:   { label: "201–400 members (16+)",     min: 201,  max: 400,  prices: { canada: 799,  usa: 799,  uk: 399, europe: 479, international: 799 } },
  r401_700:   { label: "401–700 members (16+)",     min: 401,  max: 700,  prices: { canada: 999,  usa: 999,  uk: 499, europe: 599, international: 999 } },
  r701_1200:  { label: "701–1200 members (16+)",    min: 701,  max: 1200, prices: { canada: 1199, usa: 1199, uk: 599, europe: 719, international: 1199 } },
  r1201_1500: { label: "1201–1500 members (16+)",   min: 1201, max: 1500, prices: { canada: 1399, usa: 1399, uk: 699, europe: 839, international: 1399 } },
  over_1500:  { label: "Over 1500 members (16+)",   min: 1501, max: null, prices: { canada: 1599, usa: 1599, uk: 799, europe: 959, international: 1599 } },
};

/**
 * Most respondents a purchased survey accepts: the top of its Standard Plan
 * range. Over 1500 has no upper limit, and waves on retired or missing tier
 * keys are not limited (null).
 */
export function responseLimitForTier(tier: string | null | undefined): number | null {
  if (!tier || !(tier in PRICING_TIERS)) return null;
  return PRICING_TIERS[tier as SizeTier].max;
}

/**
 * The limit that actually applies to a survey: the owner's override when set
 * (0 = no limit), otherwise the purchased tier's limit.
 */
export function responseLimitForWave(wave: { sizeTier?: string | null; responseLimitOverride?: number | null }): number | null {
  const o = wave.responseLimitOverride;
  if (typeof o === "number" && Number.isFinite(o)) return o > 0 ? o : null;
  return responseLimitForTier(wave.sizeTier);
}

export const RESPONSE_LIMIT_MESSAGE = "This survey has reached its maximum number of responses, so it can't accept more. Please let your church's survey coordinator know.";

/** The Standard Plan range for a church's total adults (16+). */
export function tierForAdults(adults: number): SizeTier {
  const n = Math.max(1, Math.floor(adults));
  return (Object.keys(PRICING_TIERS) as SizeTier[]).find((t) => {
    const { min, max } = PRICING_TIERS[t];
    return n >= min && (max === null || n <= max);
  })!;
}

export function priceForTier(tier: SizeTier, region: PricingRegion): { amount: number; currency: SupportedCurrency } {
  return { amount: PRICING_TIERS[tier].prices[region], currency: REGION_CURRENCY[region] };
}

export function priceCentsForTier(tier: SizeTier, region: PricingRegion): number {
  return Math.round(PRICING_TIERS[tier].prices[region] * 100);
}

/** Multi-site fees (Gary, December 26, 2026): per campus, and per optional one-hour campus debrief. */
export const CAMPUS_FEES: Record<PricingRegion, { campus: number; debrief: number }> = {
  canada: { campus: 200, debrief: 200 },
  usa: { campus: 200, debrief: 200 },
  uk: { campus: 100, debrief: 100 },
  europe: { campus: 120, debrief: 120 },
  international: { campus: 200, debrief: 200 },
};

/** Movement fees (Gary, December 26, 2026): setup, then a balance by churches signed up (10, 25, 50, 100 or more). */
export const MOVEMENT_FEES: Record<PricingRegion, MovementFees> = {
  canada: { setup: 1250, balances: [700, 1700, 2700, 3700] },
  usa: { setup: 1250, balances: [700, 1700, 2700, 3700] },
  uk: { setup: 625, balances: [350, 850, 1350, 1850] },
  europe: { setup: 750, balances: [420, 1020, 1620, 2220] },
  international: { setup: 1250, balances: [700, 1700, 2700, 3700] },
};

/** Training for a movement's own facilitators, and the credit for each church they serve (Gary, December 26, 2026). */
export const TRAINING_FEES: Record<PricingRegion, TrainingFees> = {
  canada: { base: 750, extra: 250, credit: 200 },
  usa: { base: 750, extra: 250, credit: 200 },
  uk: { base: 375, extra: 125, credit: 100 },
  europe: { base: 450, extra: 150, credit: 120 },
  international: { base: 750, extra: 250, credit: 200 },
};

export function publicPricingList(region: PricingRegion) {
  return (Object.keys(PRICING_TIERS) as SizeTier[]).map((tier) => ({
    tier,
    label: PRICING_TIERS[tier].label,
    min: PRICING_TIERS[tier].min,
    max: PRICING_TIERS[tier].max,
    price: PRICING_TIERS[tier].prices[region],
    currency: REGION_CURRENCY[region],
  }));
}
