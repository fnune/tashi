import type {
  FastInsulinEntry,
  GlucoseEntry,
  GlucoseUnit,
  LogMealResponse,
  MealEntryIds,
  SlowInsulinEntry,
  TimelineEntry,
  UpdateTimelineRequest,
} from "@tashi/shared";
import type { Clock } from "./clock.js";
import { DomainError } from "./errors.js";
import type { IdGenerator } from "./ids.js";
import type { Repositories } from "./repositories.js";
import { applyTimelineUpdate, type LoggableMeal, logMeal } from "./timeline.js";
import { learnVocabulary } from "./vocabulary.js";

export type NewEntry = { id?: string | undefined } & (
  | { type: "fast_insulin"; units: number }
  | { type: "slow_insulin"; units: number }
  | { type: "glucose_reading"; value: number; unit: GlucoseUnit }
);

export interface MealToLog {
  result: LoggableMeal;
  units: number;
  pre_bolus_minutes: number;
  injected_at?: string | undefined;
  meal_entry_id?: string | undefined;
  insulin_entry_id?: string | undefined;
}

export class TimelineService {
  constructor(
    private repositories: Repositories,
    private clock: Clock,
    private newId: IdGenerator,
  ) {}

  async logMeal(meal: MealToLog, timeZone: string): Promise<LogMealResponse> {
    const ids: MealEntryIds = {
      meal_entry_id: meal.meal_entry_id ?? this.newId(),
      insulin_entry_id: meal.insulin_entry_id ?? this.newId(),
    };
    const alreadyLogged = await this.loggedMeal(ids);
    if (alreadyLogged) return alreadyLogged;
    const settings = await this.repositories.settings.get();
    if (settings.bolus_insulin_id === null) {
      throw new DomainError("bolus_insulin_not_configured");
    }
    const now = this.clock();
    const injectedAt = meal.injected_at ? new Date(meal.injected_at) : now;
    if (injectedAt.getTime() > now.getTime()) {
      throw new DomainError("injection_in_future");
    }
    const logged = logMeal(
      meal.result,
      meal.units,
      meal.pre_bolus_minutes,
      settings.bolus_insulin_id,
      injectedAt,
      ids,
      timeZone,
    );
    try {
      await this.repositories.timeline.add(
        logged.insulin ? [logged.meal, logged.insulin] : [logged.meal],
      );
    } catch (error) {
      const loggedByARepeat = await this.loggedMeal(ids);
      if (loggedByARepeat) return loggedByARepeat;
      throw error;
    }
    await this.repositories.vocabulary.upsert(
      learnVocabulary(
        await this.repositories.vocabulary.list(),
        meal.result.items,
        now,
      ),
    );
    return {
      meal_entry_id: logged.meal.id,
      insulin_entry_id: logged.insulin?.id ?? null,
      units: logged.insulin?.units ?? 0,
    };
  }

  private async loggedMeal(ids: MealEntryIds): Promise<LogMealResponse | null> {
    const meal = await this.repositories.timeline.get(ids.meal_entry_id);
    if (!meal) return null;
    if (meal.type !== "meal") throw new DomainError("validation_failed");
    const insulin = await this.repositories.timeline.get(ids.insulin_entry_id);
    const ownInsulin =
      insulin?.type === "fast_insulin" && insulin.related_meal_id === meal.id
        ? insulin
        : null;
    return {
      meal_entry_id: meal.id,
      insulin_entry_id: ownInsulin?.id ?? null,
      units: ownInsulin?.units ?? 0,
    };
  }

  async addEntry(data: NewEntry, timeZone: string): Promise<TimelineEntry> {
    if (data.id) {
      const existing = await this.repositories.timeline.get(data.id);
      if (existing) return this.sameEntry(existing, data);
    }
    const base = {
      id: data.id ?? this.newId(),
      timestamp: this.clock().toISOString(),
      time_zone: timeZone,
    };
    const settings = await this.repositories.settings.get();
    let entry: TimelineEntry;

    if (data.type === "fast_insulin") {
      if (settings.bolus_insulin_id === null) {
        throw new DomainError("bolus_insulin_not_configured");
      }
      entry = {
        ...base,
        type: "fast_insulin",
        units: data.units,
        insulin_id: settings.bolus_insulin_id,
        related_meal_id: null,
      } satisfies FastInsulinEntry;
    } else if (data.type === "slow_insulin") {
      if (settings.basal_insulin_id === null) {
        throw new DomainError("basal_insulin_not_configured");
      }
      entry = {
        ...base,
        type: "slow_insulin",
        units: data.units,
        insulin_id: settings.basal_insulin_id,
      } satisfies SlowInsulinEntry;
    } else {
      entry = {
        ...base,
        type: "glucose_reading",
        value: data.value,
        unit: data.unit,
      } satisfies GlucoseEntry;
    }
    try {
      await this.repositories.timeline.add([entry]);
    } catch (error) {
      const addedByARepeat = await this.repositories.timeline.get(entry.id);
      if (addedByARepeat) return this.sameEntry(addedByARepeat, data);
      throw error;
    }
    return entry;
  }

  private sameEntry(existing: TimelineEntry, data: NewEntry): TimelineEntry {
    if (existing.type !== data.type) throw new DomainError("validation_failed");
    return existing;
  }

  async updateEntry(
    id: string,
    updates: UpdateTimelineRequest,
  ): Promise<TimelineEntry> {
    const existing = await this.repositories.timeline.get(id);
    if (!existing) throw new DomainError("not_found");
    const update = applyTimelineUpdate(existing, updates);
    if (update.status === "type_mismatch") throw new DomainError("not_found");
    if (update.status === "implausible_value") {
      throw new DomainError("validation_failed");
    }
    await this.repositories.timeline.replace(update.entry);
    return update.entry;
  }

  async deleteEntry(id: string): Promise<void> {
    if (!(await this.repositories.timeline.delete(id))) {
      throw new DomainError("not_found");
    }
  }

  clear(): Promise<void> {
    return this.repositories.timeline.clear();
  }
}
