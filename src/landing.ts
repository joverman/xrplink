import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { getFreeTrialAttestations } from "./attestation-quota.js";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const INDEX_PATH = path.join(PUBLIC_DIR, "index.html");
const PRICING_PATH = path.join(PUBLIC_DIR, "pricing.html");
const PRICING_CARDS_PATH = path.join(PUBLIC_DIR, "pricing-cards.html");

function readUsd(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** Format a USD amount for the public pricing card ($2.50, $10). */
export function formatLandingUsd(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function trialBullet(trialCount: number): string {
  if (trialCount <= 0) return "";
  const noun = trialCount === 1 ? "attestation" : "attestations";
  return `<li>${trialCount} trial ${noun} (lifetime)</li>\n      `;
}

function pricingSubtitle(trialCount: number): string {
  if (trialCount <= 0) return "Start with a free account, upgrade when you need verified receipts";
  const noun = trialCount === 1 ? "attestation" : "attestations";
  return `Start with a free account and ${trialCount} trial ${noun}, then upgrade when you need more`;
}

export function renderLandingPage(
  html: string,
  floorUsd: number = readUsd("X402_FLOOR_USD", 2.5),
  capUsd: number = readUsd("X402_CAP_USD", 10),
  cardsHtml: string = readFileSync(PRICING_CARDS_PATH, "utf8"),
  trialCount: number = getFreeTrialAttestations()
): string {
  return html
    .split("{{PRICING_CARDS}}").join(cardsHtml)
    .split("{{X402_FLOOR_USD}}").join(formatLandingUsd(floorUsd))
    .split("{{X402_CAP_USD}}").join(formatLandingUsd(capUsd))
    .split("{{FREE_TRIAL_BULLET}}").join(trialBullet(trialCount))
    .split("{{PRICING_SUBTITLE}}").join(pricingSubtitle(trialCount))
    .split("{{FREE_TRIAL_ATTESTATIONS}}").join(String(trialCount));
}

export function loadLandingHtml(): string {
  return renderLandingPage(readFileSync(INDEX_PATH, "utf8"));
}

export function loadPricingHtml(): string {
  return renderLandingPage(readFileSync(PRICING_PATH, "utf8"));
}
