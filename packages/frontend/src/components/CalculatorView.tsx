import type {
  CalculateRequest,
  CalculationResult,
  CalculationStep,
  InsulinOnBoard,
  MealEntryIds,
  Settings,
  TimelineEntry,
} from "@tashi/shared";
import {
  cycleStatus,
  latestRecentReading,
  recalculateResult,
  toLocalDateString,
  withWeight,
} from "@tashi/shared";
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import * as api from "../api.js";
import { newMealEntryIds } from "../entry-ids.js";
import { apiErrorText, type Language, t } from "../i18n.js";
import { CalculationProgress } from "./CalculationProgress.js";
import { ProfileChips } from "./ProfileChips.js";
import { ProfileSwitcher } from "./ProfileSwitcher.js";
import { SensorCard } from "./SensorCard.js";
import { FoodList, totalUnits, UnitsSummary } from "./UnitsResult.js";
import { Button } from "./ui/Button.js";
import { DateTimeField } from "./ui/Field.js";
import { Notice } from "./ui/Notice.js";
import { Segmented } from "./ui/Segmented.js";
import { Sheet } from "./ui/Sheet.js";
import "./CalculatorView.css";
import { toLocalDatetime } from "../localDateTime.js";
import { numberFormat } from "../numberFormat.js";

export interface CalculatorFormState {
  foodText: string;
  preBolusMinutes: number;
  result: CalculationResult | null;
  units: number;
  calculatedAt: string | null;
  injectedAt: string | null;
  entryIds: MealEntryIds | null;
}

interface CalculatorViewProps {
  settings: Settings;
  onSettingsSaved: (settings: Settings) => void;
  lang: Language;
  iob: InsulinOnBoard | null;
  timeline: TimelineEntry[];
  onDataChanged: () => void;
  formState: CalculatorFormState;
  onFormChange: Dispatch<SetStateAction<CalculatorFormState>>;
}

const PRE_BOLUS_OPTIONS = [0, 10, 20, 30];
const LOGGED_LATE_AFTER_MINUTES = 10;

const SETUP_ERRORS = new Set([
  "bolus_insulin_not_configured",
  "insulin_action_not_configured",
  "no_meal_window",
  "api_key_missing",
  "api_key_invalid",
]);

const API_KEY_ERRORS = new Set(["api_key_missing", "api_key_invalid"]);

function calculationErrorText(lang: Language, err: unknown): string {
  const text = apiErrorText(lang, err);
  if (
    !(err instanceof api.ApiError) ||
    err.code !== "calculation_unfinished" ||
    err.lookedUp.length === 0
  ) {
    return text;
  }
  const lookedUp = new Intl.ListFormat(lang, { type: "conjunction" }).format(
    err.lookedUp.map((food) => t(lang, "quotedFood").replace("{food}", food)),
  );
  return `${text} ${t(lang, "lookedUpBeforeStopping").replace("{foods}", lookedUp)}`;
}

export function CalculatorView({
  settings,
  onSettingsSaved,
  lang,
  iob,
  timeline,
  onDataChanged,
  formState,
  onFormChange,
}: CalculatorViewProps) {
  const {
    foodText,
    preBolusMinutes,
    result,
    units,
    calculatedAt,
    injectedAt,
    entryIds,
  } = formState;
  const loggedLate =
    calculatedAt !== null &&
    Date.now() - Date.parse(calculatedAt) >= LOGGED_LATE_AFTER_MINUTES * 60_000;
  const update = (patch: Partial<CalculatorFormState>) =>
    onFormChange((current) => ({ ...current, ...patch }));
  const [loading, setLoading] = useState(false);
  const [steps, setSteps] = useState<CalculationStep[]>([]);
  const calculation = useRef<AbortController | null>(null);
  useEffect(() => () => calculation.current?.abort(), []);
  const [error, setError] = useState<string | null>(null);
  const [clarification, setClarification] = useState<{
    kind: "needs_clarification" | "rejected";
    message: string;
  } | null>(null);
  const [setupPrompt, setSetupPrompt] = useState<{
    message: string;
    to: string;
  } | null>(null);
  const [logging, setLogging] = useState(false);
  const [logged, setLogged] = useState<string | null>(null);
  const [switchingProfile, setSwitchingProfile] = useState(false);
  const cycle = cycleStatus(settings.cycle, new Date());
  const reading = latestRecentReading(timeline, new Date());

  async function saveReading(value: number) {
    await api.createTimelineEntry({
      type: "glucose_reading",
      value,
      unit: settings.glucose_unit,
    });
    onDataChanged();
  }

  async function saveSettings(next: Settings) {
    setError(null);
    try {
      onSettingsSaved(await api.saveSettings(next));
    } catch (err) {
      setError(apiErrorText(lang, err));
    }
  }

  function selectProfile(profileId: string) {
    return saveSettings({ ...settings, active_profile_id: profileId });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!foodText.trim() || loading) return;

    setLoading(true);
    setError(null);
    setClarification(null);
    setSetupPrompt(null);
    setLogged(null);
    setSteps([]);
    update({ result: null });

    const req: CalculateRequest = { food_description: foodText.trim() };
    if (reading) req.current_blood_sugar = reading.value;
    const controller = new AbortController();
    calculation.current = controller;

    try {
      const res = await api.calculateWithSteps(
        req,
        (step) => setSteps((current) => [...current, step]),
        controller.signal,
      );
      if (res.status === "ok") {
        update({
          result: res.result,
          units: totalUnits(res.result) ?? 0,
          calculatedAt: new Date().toISOString(),
          injectedAt: null,
          entryIds: newMealEntryIds(),
        });
      } else {
        setClarification({ kind: res.status, message: res.message });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (
        err instanceof api.ApiError &&
        err.code &&
        SETUP_ERRORS.has(err.code)
      ) {
        setSetupPrompt({
          message: apiErrorText(lang, err),
          to: API_KEY_ERRORS.has(err.code) ? "/settings#api-key" : "/settings",
        });
      } else {
        setError(calculationErrorText(lang, err));
      }
    } finally {
      if (calculation.current === controller) calculation.current = null;
      setLoading(false);
    }
  }

  function cancelCalculation() {
    calculation.current?.abort();
  }

  async function logMeal(meal: CalculationResult) {
    setLogging(true);
    setError(null);
    try {
      const logged = await api.logMeal({
        result: meal,
        units,
        pre_bolus_minutes: preBolusMinutes,
        ...(loggedLate ? { injected_at: injectedAt ?? calculatedAt } : {}),
        ...entryIds,
      });
      const decimal = numberFormat(lang);
      setLogged(
        logged.units > 0
          ? t(lang, "loggedMealAndUnits").replace(
              "{units}",
              decimal.format(logged.units),
            )
          : t(lang, "loggedMealOnly"),
      );
      update({
        result: null,
        foodText: "",
        calculatedAt: null,
        injectedAt: null,
        entryIds: null,
      });
      onDataChanged();
    } catch (err) {
      setError(apiErrorText(lang, err));
    } finally {
      setLogging(false);
    }
  }

  const decimal = numberFormat(lang);

  return (
    <div className="calculator">
      <SensorCard
        settings={settings}
        lang={lang}
        reading={reading}
        iob={iob}
        cycle={cycle}
        onSaveReading={saveReading}
        onSuggestProfile={() => setSwitchingProfile(true)}
        onConfirmPeriod={() =>
          saveSettings({
            ...settings,
            cycle: {
              ...settings.cycle,
              last_period_start: toLocalDateString(new Date()),
            },
          })
        }
      />

      <ProfileChips settings={settings} lang={lang} onSelect={selectProfile} />

      {logged && <Notice tone="ok">{logged}</Notice>}

      {result ? (
        <>
          <FoodList
            result={result}
            lang={lang}
            onWeightChange={(index, weight) => {
              const items = result.items.map((item, i) =>
                i === index ? withWeight(item, weight) : item,
              );
              const next = recalculateResult(result, items, settings);
              update({ result: next, units: totalUnits(next) ?? 0 });
            }}
          />
          <UnitsSummary
            result={result}
            lang={lang}
            ratioFormat={settings.ratio_format}
            penIncrement={settings.pen_increment}
            units={units}
            onUnitsChange={(next) => update({ units: next })}
          />
          {loggedLate && calculatedAt && (
            <div className="calculator-late">
              <Notice tone="info">
                {t(lang, "calculatedLate").replace(
                  "{time}",
                  new Date(calculatedAt).toLocaleString(lang, {
                    dateStyle: "short",
                    timeStyle: "short",
                  }),
                )}
              </Notice>
              <DateTimeField
                label={t(lang, "injectedAt")}
                value={toLocalDatetime(new Date(injectedAt ?? calculatedAt))}
                max={toLocalDatetime(new Date())}
                onChange={(value) =>
                  update({ injectedAt: new Date(value).toISOString() })
                }
              />
            </div>
          )}
          <Button disabled={logging} onClick={() => logMeal(result)}>
            {units > 0
              ? t(lang, "logUnits").replace("{units}", decimal.format(units))
              : t(lang, "logMealOnly")}
          </Button>
          <section className="meal-summary">
            <p>{result.input_text}</p>
            <Button
              variant="text"
              onClick={() => {
                update({ result: null });
              }}
            >
              {t(lang, "changeMeal")}
            </Button>
          </section>
        </>
      ) : (
        <form className="meal-form" onSubmit={handleSubmit}>
          <div className="section">
            <label className="section-heading" htmlFor="meal-text">
              {t(lang, "whatAreYouEating")}
            </label>
            <textarea
              id="meal-text"
              className="meal-form-text"
              value={foodText}
              onChange={(e) => update({ foodText: e.target.value })}
              placeholder={t(lang, "foodPlaceholder")}
            />
            {clarification && (
              <Notice
                tone={clarification.kind === "rejected" ? "danger" : "warn"}
              >
                {clarification.message}
              </Notice>
            )}
          </div>
          <div className="section">
            <span className="section-heading" aria-hidden="true">
              {t(lang, "eatingIn")}
            </span>
            <Segmented
              variant="pills"
              label={t(lang, "eatingIn")}
              value={preBolusMinutes}
              options={PRE_BOLUS_OPTIONS.map((minutes) => ({
                value: minutes,
                label: minutes ? `${minutes} min` : t(lang, "now"),
              }))}
              onChange={(minutes) => update({ preBolusMinutes: minutes })}
            />
          </div>
          {loading ? (
            <CalculationProgress
              steps={steps}
              lang={lang}
              onCancel={cancelCalculation}
            />
          ) : (
            <div className="meal-form-submit">
              <Button type="submit" disabled={!foodText.trim()}>
                {t(lang, "calculateUnits")}
              </Button>
              <p
                className="meal-form-why"
                data-hidden={foodText.trim() !== "" || undefined}
              >
                {t(lang, "calculateNeedsFood")}
              </p>
            </div>
          )}
        </form>
      )}

      {error && <Notice tone="danger">{error}</Notice>}

      {setupPrompt && (
        <Notice
          tone="info"
          action={{ label: t(lang, "goToSettings"), to: setupPrompt.to }}
        >
          {setupPrompt.message}
        </Notice>
      )}

      <Sheet
        open={switchingProfile}
        title={t(lang, "switchProfile")}
        closeLabel={t(lang, "close")}
        onClose={() => setSwitchingProfile(false)}
      >
        {cycle && (
          <ProfileSwitcher
            settings={settings}
            lang={lang}
            phase={cycle.phase}
            onSelect={async (profileId) => {
              await selectProfile(profileId);
              setSwitchingProfile(false);
            }}
          />
        )}
      </Sheet>
    </div>
  );
}
