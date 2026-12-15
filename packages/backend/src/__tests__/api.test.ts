import {
  type CalculateResponse,
  DEFAULT_SETTINGS,
  type InsulinOnBoard,
  insulinRemainingFraction,
  type LogMealResponse,
  type ParsedFoodItem,
  type Settings,
  type TimelineEntry,
  type TimelinePageResponse,
} from "@tashi/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { Calculator } from "../domain/calculator.js";
import type { Clock } from "../domain/clock.js";
import { DiaryImport } from "../domain/diary-import.js";
import { InsulinUnits } from "../domain/insulin-units.js";
import { silentLogger } from "../domain/logger.js";
import { ProblemLog } from "../domain/problems.js";
import type { Repositories } from "../domain/repositories.js";
import { TimelineService } from "../domain/timeline-service.js";
import { createRoutes } from "../http/routes.js";
import { FakeFoodParser } from "./fake-food-parser.js";
import { InMemoryFoodCatalog } from "./in-memory-food-catalog.js";
import { createInMemoryRepositories } from "./in-memory-repositories.js";
import { sequentialIds } from "./sequential-ids.js";
import { signedIn, testAiConnections } from "./signed-in.js";
import { testBuild } from "./test-catalog.js";

const ENTRY_ID = "00000000-0000-4000-8000-0000000000e1";

function configured(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    meal_windows: [{ name: "all-day", start_hour: 0, end_hour: 24, ratio: 10 }],
    fat_protein_multiplier: 0,
    bolus_insulin_id: "novorapid",
    basal_insulin_id: "tresiba",
    insulin_action_minutes: 300,
    ...overrides,
  };
}

function carbItem(netCarbsPer100g: number, weightG = 100): ParsedFoodItem {
  return {
    description: "Test carb",
    fdc_id: null,
    weight_g: weightG,
    assumed_cooked: false,
    confidence: "high",
    notes: null,
    estimated_net_carbs_per_100g: netCarbsPer100g,
    user_carbs: null,
    estimated_glycemic_index: null,
    estimated_fat_per_100g: null,
    estimated_protein_per_100g: null,
    warning: null,
  };
}

type CalculateOk = Extract<CalculateResponse, { status: "ok" }>;

async function postJson(
  app: ReturnType<typeof signedIn>,
  path: string,
  body: unknown,
): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readTimeline(
  app: ReturnType<typeof signedIn>,
): Promise<TimelineEntry[]> {
  return (
    (await (await app.request("/api/timeline")).json()) as TimelinePageResponse
  ).entries;
}

function expectOkResponse(body: CalculateResponse): CalculateOk {
  if (body.status !== "ok") {
    throw new Error(
      `expected ok calculate response, got ${body.status}: ${body.message}`,
    );
  }
  return body;
}

describe("API routes", () => {
  let app: ReturnType<typeof signedIn>;
  let repositories: Repositories;
  let parser: FakeFoodParser;
  let foodCatalog: InMemoryFoodCatalog;
  let now: Date;

  beforeEach(async () => {
    repositories = createInMemoryRepositories();
    parser = new FakeFoodParser();
    foodCatalog = new InMemoryFoodCatalog(testBuild.records);
    now = new Date("2026-06-13T12:00:00.000Z");
    const clock: Clock = () => now;
    const newId = sequentialIds();
    const calculator = new Calculator(parser, foodCatalog, clock, newId);
    app = signedIn(
      createRoutes({
        insulinUnits: new InsulinUnits(repositories, calculator, clock),
        timeline: new TimelineService(repositories, clock, newId),
        diaryImport: new DiaryImport(repositories),
        repositories,
        aiConnections: testAiConnections(repositories),
        defaultTimeZone: "Europe/Berlin",
        logger: silentLogger,
        problems: new ProblemLog(repositories.problems, () => new Date(0)),
      }),
    );
  });

  it("POST /api/calculate previews the units without touching the timeline", async () => {
    parser.setResponse("100g white rice", [
      {
        description: "White rice (cooked)",
        fdc_id: 169757,
        weight_g: 100,
        assumed_cooked: true,
        confidence: "high",
        notes: null,
        estimated_net_carbs_per_100g: 28,
        user_carbs: null,
        estimated_glycemic_index: 73,
        estimated_fat_per_100g: null,
        estimated_protein_per_100g: null,
        warning: null,
      },
    ]);

    await repositories.settings.save({
      meal_windows: [{ name: "lunch", start_hour: 0, end_hour: 24, ratio: 10 }],
      correction_factor: null,
      target_blood_sugar: 6.0,
      glucose_unit: "mg/dL",
      ratio_format: "grams_per_unit",
      pen_increment: 0.5,
      fat_protein_multiplier: 0.2,
      bolus_insulin_id: "novorapid",
      basal_insulin_id: "tresiba",
      insulin_action_minutes: 300,
      language: "en",
      profiles: DEFAULT_SETTINGS.profiles,
      active_profile_id: "normal",
      cycle: { enabled: false, last_period_start: null, length_days: 28 },
    });

    const res = await app.request("/api/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ food_description: "100g white rice" }),
    });

    expect(res.status).toBe(200);
    const body = expectOkResponse((await res.json()) as CalculateResponse);
    expect(body.result.items).toHaveLength(1);
    expect(body.result.total_net_carbs_g).toBeCloseTo(27.8, 0);
    expect(await readTimeline(app)).toHaveLength(0);
  });

  it("POST /api/meals logs the meal with the units actually injected", async () => {
    parser.setResponse("rice", [carbItem(30)]);
    await repositories.settings.save(configured());
    const { result } = expectOkResponse(
      (await (
        await postJson(app, "/api/calculate", { food_description: "rice" })
      ).json()) as CalculateResponse,
    );

    const res = await postJson(app, "/api/meals", { result, units: 2.5 });
    expect(res.status).toBe(200);
    const ids = (await res.json()) as LogMealResponse;

    const timeline = await readTimeline(app);
    const meal = timeline.find((e) => e.id === ids.meal_entry_id);
    const insulin = timeline.find((e) => e.id === ids.insulin_entry_id);
    expect(meal?.type === "meal" && meal.carb_units).toBe(result.carb_units);
    expect(insulin?.type === "fast_insulin" && insulin.units).toBe(2.5);
    expect(insulin?.type === "fast_insulin" && insulin.related_meal_id).toBe(
      ids.meal_entry_id,
    );
  });

  it("POST /api/meals logged late puts the insulin and the meal at the injection time", async () => {
    parser.setResponse("rice", [carbItem(30)]);
    await repositories.settings.save(configured());
    const { result } = expectOkResponse(
      (await (
        await postJson(app, "/api/calculate", { food_description: "rice" })
      ).json()) as CalculateResponse,
    );
    const injectedAt = new Date(now.getTime() - 45 * 60_000).toISOString();

    const ids = (await (
      await postJson(app, "/api/meals", {
        result,
        units: 2,
        pre_bolus_minutes: 15,
        injected_at: injectedAt,
      })
    ).json()) as LogMealResponse;

    const timeline = await readTimeline(app);
    const insulin = timeline.find((e) => e.id === ids.insulin_entry_id);
    const meal = timeline.find((e) => e.id === ids.meal_entry_id);
    expect(insulin?.timestamp).toBe(injectedAt);
    expect(meal?.timestamp).toBe(
      new Date(now.getTime() - 30 * 60_000).toISOString(),
    );
  });

  it("POST /api/meals refuses an injection time in the future", async () => {
    parser.setResponse("rice", [carbItem(30)]);
    await repositories.settings.save(configured());
    const { result } = expectOkResponse(
      (await (
        await postJson(app, "/api/calculate", { food_description: "rice" })
      ).json()) as CalculateResponse,
    );

    const res = await postJson(app, "/api/meals", {
      result,
      units: 2,
      injected_at: new Date(now.getTime() + 60_000).toISOString(),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { code?: string }).code).toBe(
      "injection_in_future",
    );
    expect(await readTimeline(app)).toHaveLength(0);
  });

  const mealEntryIds = {
    meal_entry_id: "3f1c2a9e-5b7d-4e8a-9c01-2d3e4f5a6b7c",
    insulin_entry_id: "8a7b6c5d-4e3f-4a1b-8c2d-9e0f1a2b3c4d",
  };

  async function calculatedRice() {
    parser.setResponse("rice", [carbItem(30)]);
    await repositories.settings.save(configured());
    return expectOkResponse(
      (await (
        await postJson(app, "/api/calculate", { food_description: "rice" })
      ).json()) as CalculateResponse,
    ).result;
  }

  it("POST /api/meals repeated with the same entry ids logs the meal and its insulin once", async () => {
    const result = await calculatedRice();
    const meal = { result, units: 2.5, ...mealEntryIds };

    const first = await (await postJson(app, "/api/meals", meal)).json();
    const repeat = await postJson(app, "/api/meals", { ...meal, units: 4 });

    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual(first);
    expect(first).toEqual({ ...mealEntryIds, units: 2.5 });
    expect(await readTimeline(app)).toHaveLength(2);
  });

  it("POST /api/meals sent twice at once logs the meal and its insulin once", async () => {
    const result = await calculatedRice();
    const meal = { result, units: 2.5, ...mealEntryIds };

    const responses = await Promise.all([
      postJson(app, "/api/meals", meal),
      postJson(app, "/api/meals", meal),
    ]);

    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    expect(await readTimeline(app)).toHaveLength(2);
  });

  it("POST /api/timeline repeated with the same id adds the insulin once", async () => {
    await repositories.settings.save(configured());
    const id = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";

    const first = await (
      await postJson(app, "/api/timeline", {
        id,
        type: "fast_insulin",
        units: 2,
      })
    ).json();
    const repeat = await postJson(app, "/api/timeline", {
      id,
      type: "fast_insulin",
      units: 2,
    });

    expect(await repeat.json()).toEqual(first);
    expect(await readTimeline(app)).toHaveLength(1);
  });

  it("POST /api/calculate errors with a code when no insulin is configured", async () => {
    parser.setResponse("carbs", [carbItem(50)]);

    const res = await app.request("/api/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ food_description: "carbs" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("bolus_insulin_not_configured");
  });

  it("POST /api/calculate rejects a time no meal window covers", async () => {
    parser.setResponse("rice", [carbItem(30)]);
    await repositories.settings.save({
      ...configured(),
      meal_windows: [
        {
          name: "gap",
          start_hour: (now.getHours() + 1) % 24,
          end_hour: (now.getHours() + 2) % 24,
          ratio: 10,
        },
      ],
    });

    const res = await app.request("/api/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ food_description: "rice" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("no_meal_window");
  });

  async function calculateWindowAt(timeZone: string | undefined) {
    now = new Date("2026-06-13T04:30:00.000Z");
    parser.setResponse("rice", [carbItem(30)]);
    await repositories.settings.save({
      ...configured(),
      meal_windows: [
        { name: "morning", start_hour: 6, end_hour: 11, ratio: 8 },
        { name: "lunch", start_hour: 11, end_hour: 16, ratio: 10 },
        { name: "dinner", start_hour: 16, end_hour: 6, ratio: 12 },
      ],
    });
    const res = await app.request("/api/calculate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(timeZone === undefined ? {} : { "X-Timezone": timeZone }),
      },
      body: JSON.stringify({ food_description: "rice" }),
    });
    const { result } = expectOkResponse(
      (await res.json()) as CalculateResponse,
    );
    return result.meal_window.name;
  }

  it.each([
    ["UTC", "dinner"],
    ["Europe/Berlin", "morning"],
    ["Europe/Madrid", "morning"],
    ["America/New_York", "dinner"],
  ])("POST /api/calculate uses the X-Timezone %s for the meal window", async (timeZone, expected) => {
    expect(await calculateWindowAt(timeZone)).toBe(expected);
  });

  it.each([
    undefined,
    "Not/AZone",
  ])("POST /api/calculate falls back to the server clock for X-Timezone %s", async (timeZone) => {
    const serverHour = new Date("2026-06-13T04:30:00.000Z").getHours();
    const expected =
      serverHour >= 16 || serverHour < 6
        ? "dinner"
        : serverHour < 11
          ? "morning"
          : "lunch";
    expect(await calculateWindowAt(timeZone)).toBe(expected);
  });

  it("POST /api/meals logs no injection for zero units", async () => {
    parser.setResponse("lettuce", [carbItem(0)]);
    await repositories.settings.save(configured());
    const { result } = expectOkResponse(
      (await (
        await postJson(app, "/api/calculate", { food_description: "lettuce" })
      ).json()) as CalculateResponse,
    );

    const ids = (await (
      await postJson(app, "/api/meals", { result, units: 0 })
    ).json()) as LogMealResponse;
    expect(ids.insulin_entry_id).toBeNull();

    const timeline = await readTimeline(app);
    expect(timeline.filter((e) => e.type === "fast_insulin")).toHaveLength(0);
    expect(timeline.filter((e) => e.type === "meal")).toHaveLength(1);
  });

  it("POST /api/calculate reduces the correction by insulin on board", async () => {
    parser.setResponse("carbs", [carbItem(50)]);
    await repositories.settings.save(configured({ correction_factor: 40 }));
    await repositories.timeline.add([
      {
        id: crypto.randomUUID(),
        timestamp: new Date(now.getTime() - 30 * 60_000).toISOString(),
        time_zone: "Europe/Berlin",
        type: "fast_insulin",
        units: 10,
        insulin_id: "novorapid",
        related_meal_id: null,
      },
    ]);

    const res = await app.request("/api/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        food_description: "carbs",
        current_blood_sugar: 140,
      }),
    });

    const body = expectOkResponse((await res.json()) as CalculateResponse);
    // 50g / 10 = 5U food; BG 140, target 100, factor 40 => 1U correction,
    // fully cancelled by the >1U of insulin on board.
    const correction = body.result.correction;
    expect(correction).toBeDefined();
    expect(correction!.iob).toBeGreaterThan(1);
    expect(correction!.iob_reduction).toBe(1);
    expect(correction!.correction_units).toBe(0);
    expect(correction!.total_units).toBe(5);
  });

  it("GET /api/iob errors with a code when no insulin is configured", async () => {
    const res = await app.request("/api/iob");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("insulin_action_not_configured");
  });

  it("GET /api/iob sums active insulin from the timeline", async () => {
    await repositories.settings.save(configured());
    await repositories.timeline.add([
      {
        id: crypto.randomUUID(),
        timestamp: new Date(now.getTime() - 60 * 60_000).toISOString(),
        time_zone: "Europe/Berlin",
        type: "fast_insulin",
        units: 8,
        insulin_id: "novorapid",
        related_meal_id: null,
      },
    ]);

    const res = await app.request("/api/iob");
    expect(res.status).toBe(200);
    const iob = (await res.json()) as InsulinOnBoard;
    const expected = 8 * insulinRemainingFraction(60, 75, 300);
    expect(iob.total_units).toBeCloseTo(expected, 5);
    expect(iob.contributions).toHaveLength(1);
    expect(iob.contributions[0]!.units).toBe(8);
  });

  it("POST /api/meals offsets the meal by pre_bolus_minutes", async () => {
    parser.setResponse("a banana", [carbItem(20, 120)]);
    await repositories.settings.save(configured());
    const { result } = expectOkResponse(
      (await (
        await postJson(app, "/api/calculate", { food_description: "a banana" })
      ).json()) as CalculateResponse,
    );

    await postJson(app, "/api/meals", {
      result,
      units: 2,
      pre_bolus_minutes: 15,
    });

    const timeline = await readTimeline(app);
    const insulin = timeline.find((e) => e.type === "fast_insulin");
    const meal = timeline.find((e) => e.type === "meal");
    if (!insulin || !meal) throw new Error("expected both entries");
    const diffMinutes =
      (new Date(meal.timestamp).getTime() -
        new Date(insulin.timestamp).getTime()) /
      60_000;
    expect(diffMinutes).toBe(15);
  });

  it("POST /api/timeline creates manual entries", async () => {
    await repositories.settings.save({
      ...DEFAULT_SETTINGS,
      bolus_insulin_id: "novorapid",
      basal_insulin_id: "tresiba",
      insulin_action_minutes: 300,
    });

    const fastRes = await app.request("/api/timeline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "fast_insulin", units: 4 }),
    });
    expect(fastRes.status).toBe(201);

    const slowRes = await app.request("/api/timeline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "slow_insulin", units: 10 }),
    });
    expect(slowRes.status).toBe(201);

    const glucoseRes = await app.request("/api/timeline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "glucose_reading",
        value: 120,
        unit: "mg/dL",
      }),
    });
    expect(glucoseRes.status).toBe(201);

    const timelineRes = await app.request("/api/timeline");
    const timeline = ((await timelineRes.json()) as TimelinePageResponse)
      .entries;
    expect(timeline).toHaveLength(3);

    const types = timeline.map((e) => e.type).sort();
    expect(types).toEqual(["fast_insulin", "glucose_reading", "slow_insulin"]);
  });

  it("DELETE /api/timeline/:id removes a single entry", async () => {
    await repositories.settings.save({
      ...DEFAULT_SETTINGS,
      basal_insulin_id: "tresiba",
    });

    await app.request("/api/timeline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "slow_insulin", units: 10 }),
    });

    const timelineRes = await app.request("/api/timeline");
    const timeline = ((await timelineRes.json()) as TimelinePageResponse)
      .entries;
    expect(timeline).toHaveLength(1);

    const deleteRes = await app.request(`/api/timeline/${timeline[0]!.id}`, {
      method: "DELETE",
    });
    expect(deleteRes.status).toBe(200);

    const afterRes = await app.request("/api/timeline");
    const after = ((await afterRes.json()) as TimelinePageResponse).entries;
    expect(after).toHaveLength(0);
  });

  it("GET/PUT /api/settings round-trips", async () => {
    const getRes = await app.request("/api/settings");
    expect(getRes.status).toBe(200);

    const settings = await getRes.json();
    const updated = { ...settings, pen_increment: 1, language: "es" };

    const putRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updated),
    });
    expect(putRes.status).toBe(200);

    const getRes2 = await app.request("/api/settings");
    const saved = await getRes2.json();
    expect(saved.pen_increment).toBe(1);
    expect(saved.language).toBe("es");
  });

  it("learns food vocabulary from logged meals only", async () => {
    parser.setResponse("100g white rice", [
      {
        description: "White rice (cooked)",
        fdc_id: 169757,
        weight_g: 100,
        assumed_cooked: true,
        confidence: "high",
        notes: null,
        estimated_net_carbs_per_100g: 28,
        user_carbs: null,
        estimated_glycemic_index: 73,
        estimated_fat_per_100g: null,
        estimated_protein_per_100g: null,
        warning: null,
      },
    ]);

    await repositories.settings.save({
      meal_windows: [{ name: "lunch", start_hour: 0, end_hour: 24, ratio: 10 }],
      correction_factor: null,
      target_blood_sugar: 6.0,
      glucose_unit: "mg/dL",
      ratio_format: "grams_per_unit",
      pen_increment: 0.5,
      fat_protein_multiplier: 0.2,
      bolus_insulin_id: "novorapid",
      basal_insulin_id: "tresiba",
      insulin_action_minutes: 300,
      language: "en",
      profiles: DEFAULT_SETTINGS.profiles,
      active_profile_id: "normal",
      cycle: { enabled: false, last_period_start: null, length_days: 28 },
    });

    const { result } = expectOkResponse(
      (await (
        await postJson(app, "/api/calculate", {
          food_description: "100g white rice",
        })
      ).json()) as CalculateResponse,
    );
    expect(await repositories.vocabulary.list()).toHaveLength(0);

    await postJson(app, "/api/meals", { result, units: 3 });

    const vocab = await repositories.vocabulary.list();
    expect(vocab).toHaveLength(1);
    expect(vocab[0]!.fdc_id).toBe(169757);
    expect(vocab[0]!.description).toBe("White rice (cooked)");
    expect(vocab[0]!.use_count).toBe(1);
    expect(vocab[0]!.last_used).toBe(now.toISOString());

    await postJson(app, "/api/meals", { result, units: 3 });

    const vocab2 = await repositories.vocabulary.list();
    expect(vocab2).toHaveLength(1);
    expect(vocab2[0]!.use_count).toBe(2);
    expect(vocab2[0]!.catalog_name).toContain("Rice");
  });

  it("does not learn estimated items into vocabulary", async () => {
    parser.setResponse("100g acai bowl", [
      {
        description: "Acai bowl",
        fdc_id: null,
        weight_g: 100,
        assumed_cooked: false,
        confidence: "low",
        notes: null,
        estimated_net_carbs_per_100g: 15.0,
        user_carbs: null,
        estimated_glycemic_index: 35,
        estimated_fat_per_100g: null,
        estimated_protein_per_100g: null,
        warning: null,
      },
    ]);

    await repositories.settings.save({
      meal_windows: [{ name: "lunch", start_hour: 0, end_hour: 24, ratio: 10 }],
      correction_factor: null,
      target_blood_sugar: 6.0,
      glucose_unit: "mg/dL",
      ratio_format: "grams_per_unit",
      pen_increment: 0.5,
      fat_protein_multiplier: 0.2,
      bolus_insulin_id: "novorapid",
      basal_insulin_id: "tresiba",
      insulin_action_minutes: 300,
      language: "en",
      profiles: DEFAULT_SETTINGS.profiles,
      active_profile_id: "normal",
      cycle: { enabled: false, last_period_start: null, length_days: 28 },
    });

    await app.request("/api/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ food_description: "100g acai bowl" }),
    });

    const vocab = await repositories.vocabulary.list();
    expect(vocab).toHaveLength(0);
  });

  it("rejects invalid calculate request", async () => {
    const res = await app.request("/api/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ food_description: "" }),
    });
    expect(res.status).toBe(400);
  });
  it("PUT /api/settings keeps the Normal profile and a valid active profile", async () => {
    const withoutNormal = {
      ...DEFAULT_SETTINGS,
      profiles: DEFAULT_SETTINGS.profiles.filter((p) => p.id !== "normal"),
      active_profile_id: "sport",
    };
    const missingActive = { ...DEFAULT_SETTINGS, active_profile_id: "gone" };
    const sportActive = { ...DEFAULT_SETTINGS, active_profile_id: "sport" };

    const put = (body: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await put(withoutNormal)).status).toBe(400);
    expect((await put(missingActive)).status).toBe(400);
    expect((await put(sportActive)).status).toBe(200);
    expect((await repositories.settings.get()).active_profile_id).toBe("sport");
  });

  it("PUT /api/timeline/:id rejects a body that is not an update", async () => {
    await repositories.settings.save(configured());
    await repositories.timeline.add([
      {
        id: ENTRY_ID,
        timestamp: "2026-06-13T11:00:00.000Z",
        time_zone: "Europe/Berlin",
        type: "fast_insulin",
        units: 3,
        insulin_id: "novorapid",
        related_meal_id: null,
      },
    ]);
    for (const body of [
      { type: "fast_insulin", units: "lots" },
      { type: "fast_insulin", units: -1 },
      { type: "fast_insulin", timestamp: "yesterday-ish" },
      { units: 2 },
    ]) {
      const res = await app.request(`/api/timeline/${ENTRY_ID}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
    expect((await readTimeline(app))[0]).toMatchObject({ units: 3 });
  });
});
