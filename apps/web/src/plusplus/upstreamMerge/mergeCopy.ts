import { part, plural } from "gt-react";

import type { Step } from "@t3tools/contracts/plusplus/upstreamMerge";

import type { Tone, Translate } from "./mergeView.logic";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const toneDotClass: Readonly<Record<Tone, string>> = {
  idle: "bg-muted-foreground/50",
  new: "bg-info",
  ready: "bg-info",
  working: "bg-info",
  waiting: "bg-warning",
  failed: "bg-destructive",
  done: "bg-success",
};

export function mergeStepName(step: Step, gt: Translate): string {
  switch (step) {
    case "rules":
      return gt`Rules`;
    case "decide":
      return gt`Your decisions`;
    case "ai":
      return gt`AI`;
    case "checks":
      return gt`Checks`;
    case "commit":
      return gt`Merged locally`;
    case "ship":
      return gt`Push and PR`;
    case "land":
      return gt`Merge into main`;
  }
}

export function mergeItemCount(count: number, gt: Translate): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} item`,
      other: part`${{ count }} items`,
    },
  )}`;
}

export function mergeCheckCount(count: number, gt: Translate): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} check`,
      other: part`${{ count }} checks`,
    },
  )}`;
}

export function mergeChecksFailed(count: number, gt: Translate): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} check failed`,
      other: part`${{ count }} checks failed`,
    },
  )}`;
}

export function mergeChecksFailedSentence(count: number, gt: Translate): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} check failed.`,
      other: part`${{ count }} checks failed.`,
    },
  )}`;
}

export function mergeChecksFailedOnPr(count: number, gt: Translate): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} check failed on the pull request`,
      other: part`${{ count }} checks failed on the pull request`,
    },
  )}`;
}

export function mergeDuration(durationMs: number, gt: Translate): string {
  const elapsed = Math.max(0, durationMs);
  if (elapsed < MINUTE_MS) {
    const count = Math.round(elapsed / 1000);
    return gt`${plural(
      { count },
      { one: part`${{ count }} second`, other: part`${{ count }} seconds` },
    )}`;
  }
  if (elapsed < HOUR_MS) {
    const count = Math.round(elapsed / MINUTE_MS);
    return gt`${plural(
      { count },
      { one: part`${{ count }} minute`, other: part`${{ count }} minutes` },
    )}`;
  }
  const count = Math.round(elapsed / HOUR_MS);
  return gt`${plural(
    { count },
    { one: part`${{ count }} hour`, other: part`${{ count }} hours` },
  )}`;
}

export function mergeSastDate(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Africa/Johannesburg",
  }).format(new Date(value));
}

export function mergeSastTime(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "Africa/Johannesburg",
  }).format(new Date(value));
}

/** Names its time zone, so it can stand alone. */
export function mergeSastDateTime(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeStyle: "long",
    hourCycle: "h23",
    timeZone: "Africa/Johannesburg",
  }).format(new Date(value));
}

// Whole sentences per count: a count word placed into a sentence breaks case endings.
export function mergeFixHereLabel(count: number, gt: Translate): string {
  if (count <= 1) return gt`Fix it here`;
  if (count === 2) return gt`Fix both here`;
  return gt`Fix all ${{ count }} here`;
}

export function mergeFixRunsChecks(count: number, gt: Translate): string {
  if (count <= 1) return gt`Fixing it runs the checks again.`;
  if (count === 2) return gt`Fixing both runs the checks again.`;
  return gt`Fixing all ${{ count }} runs the checks again.`;
}
