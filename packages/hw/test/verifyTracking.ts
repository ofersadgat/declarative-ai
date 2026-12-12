/**
 * Write tracking VERIFIED (SPEC §4.8): every engine this suite makes walks the whole heap after each
 * tracked flush and throws on a write tracking missed — and no test may end with a miss recorded.
 */
import { afterEach, expect } from "vitest";
import { takeWriteTrackingMisses } from "../src/writeTracking.js";

process.env.HW_VERIFY_TRACKING = "1";

afterEach(() => {
  expect(takeWriteTrackingMisses()).toEqual([]);
});
