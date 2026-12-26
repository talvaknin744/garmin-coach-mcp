import assert from "node:assert/strict";
import test from "node:test";

import {
  activitySummary,
  bodyBatterySummary,
  hrvSummary,
  GarminAdapter,
} from "../src/garmin-adapter.js";
import { GarminClient } from "../src/garmin-client.js";

test("activity summary excludes user-chosen names", () => {
  const summary = activitySummary([
    {
      activityId: 1,
      activityName: "Home to Work",
      activityType: { typeKey: "running" },
      distance: 5000,
    },
  ]);
  assert.equal(JSON.stringify(summary).includes("Home to Work"), false);
  assert.deepEqual(summary, [
    {
      activityId: 1,
      activityType: "running",
      startTimeLocal: undefined,
      duration: undefined,
      distance: 5000,
      averageHR: undefined,
      maxHR: undefined,
      aerobicTrainingEffect: undefined,
      anaerobicTrainingEffect: undefined,
      activityTrainingLoad: undefined,
    },
  ]);
});

test("uses the Personal API descriptors and most recent reading", () => {
  const report = [
    {
      date: "2026-10-23",
      charged: 46,
      drained: 32,
      bodyBatteryValueDescriptorDTOList: [
        {
          bodyBatteryValueDescriptorIndex: 0,
          bodyBatteryValueDescriptorKey: "bodyBatteryLevel",
        },
        {
          bodyBatteryValueDescriptorIndex: 2,
          bodyBatteryValueDescriptorKey: "timestamp",
        },
      ],
      bodyBatteryValuesArray: [
        [63, "x", 3000],
        [32, "x", 1000],
        [79, "x", 2000],
        [-1, "x", 4000],
      ],
      bodyBatteryDynamicFeedbackEvent: { bodyBatteryLevel: "20" },
    },
  ];
  assert.deepEqual(bodyBatterySummary(report, "2026-10-23"), {
    charged: 46,
    drained: 32,
    current: 63,
    highest: 79,
    lowest: 32,
    latestReadingTimestamp: 3000,
  });
  assert.deepEqual(bodyBatterySummary(report, "2026-10-24"), {});
});

test("uses nightly HRV summary rather than the first individual reading", () => {
  assert.deepEqual(
    hrvSummary({
      hrvReadings: [{ hrvValue: 30 }],
      hrvSummary: {
        weeklyAvg: 64,
        lastNightAvg: 68,
        lastNight5MinHigh: 83,
        status: "BALANCED",
        baseline: { balancedLow: 50, balancedUpper: 80 },
        userProfilePk: 123,
      },
    }),
    {
      weeklyAvg: 64,
      lastNightAvg: 68,
      lastNight5MinHigh: 83,
      status: "BALANCED",
      baseline: { balancedLow: 50, balancedUpper: 80 },
    }
  );
});

test("snapshot returns independent HRV and Body Battery while SSO fails", async () => {
  const previous = process.env.GARMIN_PERSONAL_API_KEY;
  process.env.GARMIN_PERSONAL_API_KEY = "fake-key";
  const response = (body: unknown) => {
    const text = JSON.stringify(body);
    return { status: 200, text, content: Buffer.from(text) };
  };
  try {
    const client = new GarminClient({
      personalApiKey: "fake-key",
      tokenProvider: {
        getToken: async () => {
          throw new Error("SSO rate limited");
        },
        recoverRejectedToken: async () => {
          throw new Error("SSO rate limited");
        },
      },
      requester: async (method, url) => {
        if (method === "POST")
          return response({ access_token: "fake-bearer", expires_in: 3600 });
        if (url.includes("/hrv-service/"))
          return response({ hrvSummary: { lastNightAvg: 67 } });
        if (url.includes("/bodyBattery/")) {
          assert.match(url, /startDate=2026-10-23&endDate=2026-10-23/);
          return response([
            {
              date: "2026-10-23",
              bodyBatteryValueDescriptorDTOList: [
                {
                  bodyBatteryValueDescriptorIndex: 0,
                  bodyBatteryValueDescriptorKey: "timestamp",
                },
                {
                  bodyBatteryValueDescriptorIndex: 1,
                  bodyBatteryValueDescriptorKey: "bodyBatteryLevel",
                },
              ],
              bodyBatteryValuesArray: [
                [1000, 72],
                [2000, 61],
              ],
            },
          ]);
        }
        return response({});
      },
    });
    const snapshot = await new GarminAdapter(client).getCoachingSnapshot(
      "2026-10-23"
    );
    assert.equal(snapshot.hrv.lastNightAvg, 67);
    assert.equal(snapshot.bodyBattery.current, 61);
    assert.equal(snapshot.freshness.sources.hrv.status, "ok");
    assert.equal(snapshot.freshness.sources.bodyBattery.status, "ok");
    assert.equal(
      snapshot.freshness.sources.trainingReadiness.status,
      "unavailable"
    );
  } finally {
    if (previous === undefined) delete process.env.GARMIN_PERSONAL_API_KEY;
    else process.env.GARMIN_PERSONAL_API_KEY = previous;
  }
});

test("snapshot rate limit does not attempt fallback SSO reads", async () => {
  const previous = process.env.GARMIN_PERSONAL_API_KEY;
  process.env.GARMIN_PERSONAL_API_KEY = "fake-key";
  let ssoCalls = 0;
  let exchanges = 0;
  try {
    const client = new GarminClient({
      personalApiKey: "fake-key",
      tokenProvider: {
        getToken: async () => {
          ssoCalls++;
          throw new Error("SSO must not be attempted");
        },
        recoverRejectedToken: async () => {
          ssoCalls++;
          throw new Error("SSO must not be attempted");
        },
      },
      requester: async () => {
        exchanges++;
        return {
          status: 429,
          text: "",
          content: Buffer.alloc(0),
          retryAfter: "1200",
        };
      },
    });
    const adapter = new GarminAdapter(client);
    for (let i = 0; i < 2; i++) {
      const snapshot = await adapter.getCoachingSnapshot("2026-10-23");
      assert.match(
        snapshot.freshness.sources.hrv.error ?? "",
        /retry after 1200 seconds/
      );
      assert.match(
        snapshot.freshness.sources.trainingReadiness.error ?? "",
        /SSO read skipped/
      );
    }
    assert.equal(ssoCalls, 0);
    assert.equal(exchanges, 1);
  } finally {
    if (previous === undefined) delete process.env.GARMIN_PERSONAL_API_KEY;
    else process.env.GARMIN_PERSONAL_API_KEY = previous;
  }
});
