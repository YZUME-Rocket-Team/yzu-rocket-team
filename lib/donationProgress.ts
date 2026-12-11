import "server-only";

import { unstable_cache } from "next/cache";
import { connection } from "next/server";

import { donationCampaign2027, donationCampaignWindow2027 } from "@/data/donationCampaign";

import { DonationFailure, reportDonationFailure } from "./donationDiagnostics";
import { refreshDonationTotals as fetchDonationTotals, isIsoDate, readManualSnapshot, type DateRange, type DonationListSource, type DonationSnapshot } from "./donations";

const revalidateSeconds = 86_400;
const failureRetryMs = 5 * 60 * 1_000;
// Warm-instance throttling only. Next's shared cache owns every successful snapshot.
let retryAfter = 0;
let inFlight: Promise<DonationSnapshot> | null = null;

class DonationRefreshUnavailable extends Error {}

const refreshSnapshot = async (
  sources: readonly DonationListSource[],
  purpose: string,
  range: DateRange,
) => {
  if (inFlight) return inFlight;
  if (Date.now() < retryAfter) throw new DonationRefreshUnavailable("Donation source retry is cooling down");

  inFlight = fetchDonationTotals(sources, purpose, range)
    .then(({ amount, downloads, elapsedMs }) => {
      const updatedAt = new Date().toISOString();
      console.info(JSON.stringify({
        event: "donation_progress_snapshot_generated",
        operation: "refresh",
        snapshotGeneratedAt: updatedAt,
        elapsedMs,
        downloads,
      }));
      return { amount, updatedAt };
    })
    .catch(() => {
      retryAfter = Date.now() + failureRetryMs;
      // Throw so a failed refresh cannot replace the last completed aggregate.
      throw new DonationRefreshUnavailable("Official donation totals could not be refreshed");
    })
    .finally(() => { inFlight = null; });
  return inFlight;
};

// Next 16.4.6 uses callback.toString() in the Data Cache key. Pin the exact
// webpack callback from Production 3c23a82 so this hotfix reuses its snapshots.
// Recheck this compatibility code when upgrading Next or changing the snapshot schema.
const productionV1Callback = "async(a,b,c)=>{if(e8)return e8;if(Date.now()<e7)throw Error(\"Donation source retry is cooling down\");return e8=e6(a,b,c).then(({amount:a})=>({amount:a,updatedAt:new Date().toISOString()})).catch(()=>{throw e7=Date.now()+3e5,Error(\"Official donation totals could not be refreshed\")}).finally(()=>{e8=null})}";
Object.defineProperty(refreshSnapshot, "toString", { value: () => productionV1Callback });

const getCachedSnapshot = unstable_cache(refreshSnapshot, ["yzu-2027-donation-progress-v1"], {
  revalidate: revalidateSeconds,
});

export async function getDonationProgress(): Promise<DonationSnapshot | null> {
  const startedAt = performance.now();
  const amountSetting = process.env.DONATION_FALLBACK_AMOUNT;
  const dateSetting = process.env.DONATION_FALLBACK_DATE;
  const fallback = readManualSnapshot(amountSetting, dateSetting);
  if (!fallback && (amountSetting?.trim() || dateSetting?.trim())) {
    reportDonationFailure(new DonationFailure("INVALID_MANUAL_SNAPSHOT"), startedAt, "configuration", failureRetryMs);
  }

  const enabled = process.env.DONATION_SCRAPE_ENABLED;
  if (enabled !== "true") {
    if (enabled && enabled !== "false") {
      reportDonationFailure(new DonationFailure("INVALID_SCRAPE_SWITCH"), startedAt, "configuration", failureRetryMs);
    }
    return fallback;
  }

  const { from, through } = donationCampaignWindow2027();
  if (!from || !through || !isIsoDate(from) || !isIsoDate(through) || from > through) {
    reportDonationFailure(new DonationFailure("INVALID_CAMPAIGN_DATES"), startedAt, "configuration", failureRetryMs);
    return fallback;
  }

  // Skip network requests during build, even when production settings enable polling.
  await connection();
  try {
    return await getCachedSnapshot(donationCampaign2027.sources, donationCampaign2027.purpose, { from, through });
  } catch (error) {
    // Refresh attempts report at their source. Cooling down does not run a refresh.
    if (!(error instanceof DonationRefreshUnavailable)) {
      reportDonationFailure(new DonationFailure("CACHE_ACCESS_FAILED"), startedAt, "cache", failureRetryMs);
    }
    return fallback;
  }
}
