import "server-only";

import { unstable_cache } from "next/cache";
import { connection } from "next/server";

import { donationCampaign2027, donationCampaignWindow2027 } from "@/data/donationCampaign";

import { fetchDonationTotals, isIsoDate, readManualSnapshot, type DateRange, type DonationListSource, type DonationSnapshot } from "./donations";

const revalidateSeconds = 86_400;
const failureRetryMs = 5 * 60 * 1_000;
// Pending downloads and retry deadlines are local to this server instance.
const refreshes = new Map<string, Promise<DonationSnapshot> | number>();

const getCachedSnapshot = unstable_cache(async (
  sources: readonly DonationListSource[],
  purpose: string,
  range: DateRange,
) => {
  const key = JSON.stringify([sources, purpose, range]);
  const refresh = refreshes.get(key);
  if (typeof refresh === "number") {
    if (Date.now() < refresh) throw new Error("Donation source retry is cooling down");
  } else if (refresh) {
    return refresh;
  }

  const pending = fetchDonationTotals(sources, purpose, range)
    .then(({ amount }) => ({ amount, updatedAt: new Date().toISOString() }))
    .catch(() => {
      refreshes.set(key, Date.now() + failureRetryMs);
      // Throw so a failed refresh cannot replace the last completed aggregate.
      throw new Error("Official donation totals could not be refreshed");
    })
    .finally(() => {
      if (refreshes.get(key) === pending) refreshes.delete(key);
    });
  refreshes.set(key, pending);
  return pending;
}, ["yzu-2027-donation-progress-v2"], { revalidate: revalidateSeconds });

export async function getDonationProgress(): Promise<DonationSnapshot | null> {
  const fallback = readManualSnapshot(process.env.DONATION_FALLBACK_AMOUNT, process.env.DONATION_FALLBACK_DATE);
  const { from, through } = donationCampaignWindow2027();
  if (process.env.DONATION_SCRAPE_ENABLED !== "true"
    || !from || !through || !isIsoDate(from) || !isIsoDate(through) || from > through) return fallback;

  // Skip network requests during build, even when production settings enable polling.
  await connection();
  try {
    return await getCachedSnapshot(donationCampaign2027.sources, donationCampaign2027.purpose, { from, through });
  } catch {
    return fallback;
  }
}
