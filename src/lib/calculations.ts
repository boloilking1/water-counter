export interface Bottle {
  id: string;
  user_id: string;
  size_ml: number;
  is_active: boolean;
  started_at: string;
  finished_at: string | null;
}

export interface Sip {
  id: string;
  bottle_id: string;
  user_id: string;
  created_at: string;
}

export interface DailyStats {
  liters: number;
  sipsCount: number;
  avgSipMl: number;
  avgIntervalMinutes: number | null;
}

export interface WeeklyDayData {
  date: string;
  label: string;
  liters: number;
  sips: number;
}

export interface WeeklySummary {
  totalLiters: number;
  activeDaysAvgLiters: number;
}

export type PacingStatus = 'ahead' | 'on_track' | 'behind';

export interface TodayPacing {
  expectedLiters: number;
  deltaMl: number;
  projectedLiters: number;
  status: PacingStatus;
}

export interface TimeBuckets {
  morning: number;
  afternoon: number;
  evening: number;
}

export interface MonthlyDayData {
  date: string;
  day: number;
  liters: number;
  sips: number;
  isFuture: boolean;
  isToday: boolean;
}

export interface MonthlyCalendarData {
  year: number;
  month: number;
  monthLabel: string;
  startWeekdayOffset: number;
  days: MonthlyDayData[];
  totalLiters: number;
  activeDaysAvgLiters: number;
  goalHitDays: number;
}

export interface HydrationStreak {
  currentStreak: number;
  todayHit: boolean;
}

export const DEFAULT_SIP_ML = 90;
const PRIOR_SIPS_WEIGHT = 10;
const SIZE_PRIOR_WEIGHT = 8;
const MIN_VALID_SIP_ML = 15;
const MAX_VALID_SIP_ML = 250;
const MAX_RECENT_BOTTLES = 15;
const RECENCY_DECAY = 0.92;

const WAKING_START_MIN = 8 * 60; // 08:00
const WAKING_END_MIN = 22 * 60; // 22:00
const WAKING_DURATION_MIN = WAKING_END_MIN - WAKING_START_MIN; // 840 min
const PACING_MIN_MINUTE = 8 * 60 + 30; // 08:30

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Converte una Date o stringa ISO in data locale `YYYY-MM-DD`.
 * Evita il bug UTC a cavallo di mezzanotte.
 */
export function toLocalDateStr(dateOrIso: Date | string): string {
  const d = typeof dateOrIso === 'string' ? new Date(dateOrIso) : dateOrIso;
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function groupSipsByBottle(sips: Sip[]): Map<string, Sip[]> {
  const map = new Map<string, Sip[]>();
  for (const sip of sips) {
    const existing = map.get(sip.bottle_id);
    if (existing) {
      existing.push(sip);
    } else {
      map.set(sip.bottle_id, [sip]);
    }
  }
  return map;
}

export function groupSipsByDate(sips: Sip[]): Map<string, Sip[]> {
  const map = new Map<string, Sip[]>();
  for (const sip of sips) {
    const dateKey = toLocalDateStr(sip.created_at);
    const existing = map.get(dateKey);
    if (existing) {
      existing.push(sip);
    } else {
      map.set(dateKey, [sip]);
    }
  }
  return map;
}

function getValidCompletedBottles(
  bottles: Bottle[],
  sipsByBottle: Map<string, Sip[]>,
  discardedIds: Set<string>
): Array<{ bottle: Bottle; sipCount: number; mlPerSip: number }> {
  const completed = bottles
    .filter((b) => !b.is_active && !discardedIds.has(b.id))
    .sort((a, b) => {
      const timeA = new Date(a.finished_at ?? a.started_at).getTime();
      const timeB = new Date(b.finished_at ?? b.started_at).getTime();
      return timeB - timeA;
    });

  const valid: Array<{ bottle: Bottle; sipCount: number; mlPerSip: number }> = [];

  for (const bottle of completed) {
    const sipCount = sipsByBottle.get(bottle.id)?.length ?? 0;
    if (sipCount <= 0) continue;

    const mlPerSip = bottle.size_ml / sipCount;
    if (mlPerSip < MIN_VALID_SIP_ML || mlPerSip > MAX_VALID_SIP_ML) continue;

    valid.push({ bottle, sipCount, mlPerSip });
    if (valid.length >= MAX_RECENT_BOTTLES) break;
  }

  return valid;
}

function computeAverageSipMlFromMap(
  bottles: Bottle[],
  sipsByBottle: Map<string, Sip[]>,
  discardedIds: Set<string>,
  preferredSizeMl?: number
): number {
  const validBottles = getValidCompletedBottles(bottles, sipsByBottle, discardedIds);
  if (validBottles.length === 0) return DEFAULT_SIP_ML;

  let weightedMlSum = 0;
  let weightedSipsSum = 0;

  for (let i = 0; i < validBottles.length; i++) {
    const { bottle, sipCount } = validBottles[i];
    const weight = RECENCY_DECAY ** i;
    weightedMlSum += weight * bottle.size_ml;
    weightedSipsSum += weight * sipCount;
  }

  const globalAvg =
    (PRIOR_SIPS_WEIGHT * DEFAULT_SIP_ML + weightedMlSum) /
    (PRIOR_SIPS_WEIGHT + weightedSipsSum);

  let result = globalAvg;

  if (preferredSizeMl !== undefined) {
    const sameSize = validBottles.filter((item) => item.bottle.size_ml === preferredSizeMl);
    if (sameSize.length > 0) {
      let sizeWeightedMl = 0;
      let sizeWeightedSips = 0;
      for (let i = 0; i < sameSize.length; i++) {
        const weight = RECENCY_DECAY ** i;
        sizeWeightedMl += weight * sameSize[i].bottle.size_ml;
        sizeWeightedSips += weight * sameSize[i].sipCount;
      }
      result =
        (SIZE_PRIOR_WEIGHT * globalAvg + sizeWeightedMl) /
        (SIZE_PRIOR_WEIGHT + sizeWeightedSips);
    }
  }

  return Math.round(clamp(result, MIN_VALID_SIP_ML, MAX_VALID_SIP_ML));
}

/**
 * Calcola il volume medio reale per sorso con filtro outlier,
 * smoothing bayesiano, decadimento temporale e blend opzionale per formato.
 */
export function getAverageSipMl(
  bottles: Bottle[],
  sips: Sip[],
  discardedIds: Set<string> = new Set(),
  preferredSizeMl?: number
): number {
  const sipsByBottle = groupSipsByBottle(sips);
  return computeAverageSipMlFromMap(bottles, sipsByBottle, discardedIds, preferredSizeMl);
}

/**
 * Calcola il volume attribuito a un singolo sorso appartenente a una bottiglia.
 * - Bottiglia chiusa non scartata: ripartizione esatta size_ml / n.
 * - Bottiglia attiva o scartata: stima per formato con cap totale a size_ml,
 *   così il totale non supera mai la capacità reale della bottiglia.
 */
export function getSipVolumeMl(
  bottle: Bottle | undefined,
  bottles: Bottle[],
  sipsByBottle: Map<string, Sip[]>,
  discardedIds: Set<string>,
  globalAvgMl: number
): number {
  if (!bottle) return globalAvgMl;

  const sipCount = sipsByBottle.get(bottle.id)?.length ?? 0;
  if (sipCount <= 0) return globalAvgMl;

  if (!bottle.is_active && !discardedIds.has(bottle.id)) {
    return bottle.size_ml / sipCount;
  }

  const estPerSip = computeAverageSipMlFromMap(
    bottles,
    sipsByBottle,
    discardedIds,
    bottle.size_ml
  );
  const cappedTotal = Math.min(sipCount * estPerSip, bottle.size_ml);
  return cappedTotal / sipCount;
}

function buildBottleMap(bottles: Bottle[]): Map<string, Bottle> {
  const map = new Map<string, Bottle>();
  for (const bottle of bottles) {
    map.set(bottle.id, bottle);
  }
  return map;
}

function computeAvgIntervalMinutes(daySips: Sip[]): number | null {
  if (daySips.length < 2) return null;

  const times = daySips
    .map((s) => new Date(s.created_at).getTime())
    .sort((a, b) => a - b);

  let diffSumMs = 0;
  let intervals = 0;
  for (let i = 1; i < times.length; i++) {
    const diff = times[i] - times[i - 1];
    if (diff >= 0) {
      diffSumMs += diff;
      intervals += 1;
    }
  }

  if (intervals === 0) return null;
  return Math.round(diffSumMs / intervals / 60000);
}

/**
 * Calcola le statistiche giornaliere per una data locale (`YYYY-MM-DD`).
 */
export function calculateDailyStats(
  bottles: Bottle[],
  sips: Sip[],
  targetDate: string,
  discardedIds: Set<string> = new Set()
): DailyStats {
  const sipsByBottle = groupSipsByBottle(sips);
  const sipsByDate = groupSipsByDate(sips);
  const bottleMap = buildBottleMap(bottles);
  const avgSipMl = computeAverageSipMlFromMap(bottles, sipsByBottle, discardedIds);
  const daySips = sipsByDate.get(targetDate) ?? [];

  const volumeByBottleCache = new Map<string, number>();
  let totalMl = 0;

  for (const sip of daySips) {
    let perSipMl = volumeByBottleCache.get(sip.bottle_id);
    if (perSipMl === undefined) {
      const parentBottle = bottleMap.get(sip.bottle_id);
      perSipMl = getSipVolumeMl(parentBottle, bottles, sipsByBottle, discardedIds, avgSipMl);
      volumeByBottleCache.set(sip.bottle_id, perSipMl);
    }
    totalMl += perSipMl;
  }

  return {
    liters: totalMl / 1000,
    sipsCount: daySips.length,
    avgSipMl,
    avgIntervalMinutes: computeAvgIntervalMinutes(daySips),
  };
}

/**
 * Calcola i dati degli ultimi 7 giorni in ora locale per il grafico.
 */
export function getWeeklyChartData(
  bottles: Bottle[],
  sips: Sip[],
  discardedIds: Set<string> = new Set()
): WeeklyDayData[] {
  const sipsByBottle = groupSipsByBottle(sips);
  const sipsByDate = groupSipsByDate(sips);
  const bottleMap = buildBottleMap(bottles);
  const avgSipMl = computeAverageSipMlFromMap(bottles, sipsByBottle, discardedIds);
  const volumeByBottleCache = new Map<string, number>();

  const days: WeeklyDayData[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = toLocalDateStr(d);
    const dayLabel = d.toLocaleDateString('it-IT', { weekday: 'narrow' });
    const daySips = sipsByDate.get(dateStr) ?? [];

    let totalMl = 0;
    for (const sip of daySips) {
      let perSipMl = volumeByBottleCache.get(sip.bottle_id);
      if (perSipMl === undefined) {
        const parentBottle = bottleMap.get(sip.bottle_id);
        perSipMl = getSipVolumeMl(parentBottle, bottles, sipsByBottle, discardedIds, avgSipMl);
        volumeByBottleCache.set(sip.bottle_id, perSipMl);
      }
      totalMl += perSipMl;
    }

    days.push({
      date: dateStr,
      label: dayLabel,
      liters: Number((totalMl / 1000).toFixed(2)),
      sips: daySips.length,
    });
  }

  return days;
}

/**
 * Riepilogo settimanale onesto: la media esclude i giorni vuoti e,
 * appena ci sono giorni passati attivi, non viene abbassata da oggi ancora in corso.
 */
export function getWeeklySummary(
  weeklyData: WeeklyDayData[],
  todayStr: string
): WeeklySummary {
  const totalLiters = weeklyData.reduce((acc, curr) => acc + curr.liters, 0);
  const pastActiveDays = weeklyData.filter((d) => d.date !== todayStr && d.liters > 0);
  const basisDays =
    pastActiveDays.length > 0
      ? pastActiveDays
      : weeklyData.filter((d) => d.liters > 0);

  const activeDaysAvgLiters =
    basisDays.length > 0
      ? basisDays.reduce((acc, curr) => acc + curr.liters, 0) / basisDays.length
      : 0;

  return {
    totalLiters,
    activeDaysAvgLiters,
  };
}

/**
 * Ritmo giornaliero rispetto alla fascia di veglia 08:00–22:00.
 */
export function getTodayPacing(
  todayLiters: number,
  goalLiters: number,
  now: Date = new Date()
): TodayPacing | null {
  if (todayLiters <= 0 || goalLiters <= 0) return null;

  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  if (currentMinutes < PACING_MIN_MINUTE) return null;

  const minsSinceStart = currentMinutes - WAKING_START_MIN;
  const elapsedFraction = clamp(minsSinceStart / WAKING_DURATION_MIN, 0.05, 1);
  const expectedLiters = goalLiters * elapsedFraction;
  const deltaMl = Math.round((todayLiters - expectedLiters) * 1000);
  const projectedLiters = Math.min(goalLiters * 2.5, todayLiters / elapsedFraction);

  let status: PacingStatus = 'on_track';
  if (deltaMl >= 100) status = 'ahead';
  else if (deltaMl < -150) status = 'behind';

  return {
    expectedLiters,
    deltaMl,
    projectedLiters,
    status,
  };
}

/**
 * Conta i sorsi di oggi suddivisi per fascia oraria locale.
 */
export function getTodayTimeBuckets(sips: Sip[], todayStr: string): TimeBuckets {
  const buckets: TimeBuckets = { morning: 0, afternoon: 0, evening: 0 };

  for (const sip of sips) {
    if (toLocalDateStr(sip.created_at) !== todayStr) continue;
    const hour = new Date(sip.created_at).getHours();
    if (hour < 13) buckets.morning += 1;
    else if (hour < 19) buckets.afternoon += 1;
    else buckets.evening += 1;
  }

  return buckets;
}

/**
 * Calcola i dati mensili in ora locale per la griglia calendario nel Recap.
 */
export function getMonthlyCalendarData(
  bottles: Bottle[],
  sips: Sip[],
  year: number,
  month: number,
  dailyGoal: number,
  discardedIds: Set<string> = new Set(),
  todayStr: string = toLocalDateStr(new Date())
): MonthlyCalendarData {
  const sipsByBottle = groupSipsByBottle(sips);
  const sipsByDate = groupSipsByDate(sips);
  const bottleMap = buildBottleMap(bottles);
  const avgSipMl = computeAverageSipMlFromMap(bottles, sipsByBottle, discardedIds);
  const volumeByBottleCache = new Map<string, number>();

  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const startWeekdayOffset = (new Date(year, month, 1).getDay() + 6) % 7; // Lunedì = 0
  const rawLabel = new Date(year, month, 1).toLocaleDateString('it-IT', {
    month: 'long',
    year: 'numeric',
  });
  const monthLabel = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);

  const days: MonthlyDayData[] = [];
  let totalLiters = 0;
  let activeDaysCount = 0;
  let goalHitDays = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const daySips = sipsByDate.get(dateStr) ?? [];

    let totalMl = 0;
    for (const sip of daySips) {
      let perSipMl = volumeByBottleCache.get(sip.bottle_id);
      if (perSipMl === undefined) {
        const parentBottle = bottleMap.get(sip.bottle_id);
        perSipMl = getSipVolumeMl(parentBottle, bottles, sipsByBottle, discardedIds, avgSipMl);
        volumeByBottleCache.set(sip.bottle_id, perSipMl);
      }
      totalMl += perSipMl;
    }

    const liters = Number((totalMl / 1000).toFixed(2));
    if (liters > 0) {
      totalLiters += liters;
      activeDaysCount += 1;
    }
    if (dailyGoal > 0 && liters >= dailyGoal) {
      goalHitDays += 1;
    }

    days.push({
      date: dateStr,
      day,
      liters,
      sips: daySips.length,
      isFuture: dateStr > todayStr,
      isToday: dateStr === todayStr,
    });
  }

  return {
    year,
    month,
    monthLabel,
    startWeekdayOffset,
    days,
    totalLiters: Number(totalLiters.toFixed(2)),
    activeDaysAvgLiters: activeDaysCount > 0 ? totalLiters / activeDaysCount : 0,
    goalHitDays,
  };
}

/**
 * Calcola la streak attuale di giorni consecutivi con obiettivo raggiunto.
 * Se oggi non è ancora stato raggiunto, parte da ieri così la serie resta attiva durante la giornata.
 */
export function getHydrationStreak(
  bottles: Bottle[],
  sips: Sip[],
  dailyGoal: number,
  todayStr: string = toLocalDateStr(new Date()),
  discardedIds: Set<string> = new Set()
): HydrationStreak {
  if (dailyGoal <= 0) return { currentStreak: 0, todayHit: false };

  const sipsByBottle = groupSipsByBottle(sips);
  const sipsByDate = groupSipsByDate(sips);
  const bottleMap = buildBottleMap(bottles);
  const avgSipMl = computeAverageSipMlFromMap(bottles, sipsByBottle, discardedIds);
  const volumeByBottleCache = new Map<string, number>();

  const litersByDate = new Map<string, number>();
  for (const [dateKey, daySips] of sipsByDate.entries()) {
    let totalMl = 0;
    for (const sip of daySips) {
      let perSipMl = volumeByBottleCache.get(sip.bottle_id);
      if (perSipMl === undefined) {
        const parentBottle = bottleMap.get(sip.bottle_id);
        perSipMl = getSipVolumeMl(parentBottle, bottles, sipsByBottle, discardedIds, avgSipMl);
        volumeByBottleCache.set(sip.bottle_id, perSipMl);
      }
      totalMl += perSipMl;
    }
    litersByDate.set(dateKey, Number((totalMl / 1000).toFixed(2)));
  }

  const todayHit = (litersByDate.get(todayStr) ?? 0) >= dailyGoal;
  const [y, m, d] = todayStr.split('-').map(Number);
  const cursor = new Date(y, m - 1, d);
  if (!todayHit) {
    cursor.setDate(cursor.getDate() - 1);
  }

  let currentStreak = 0;
  for (let i = 0; i < 90; i++) {
    const dateKey = toLocalDateStr(cursor);
    if ((litersByDate.get(dateKey) ?? 0) >= dailyGoal) {
      currentStreak += 1;
      cursor.setDate(cursor.getDate() - 1);
    } else {
      break;
    }
  }

  return { currentStreak, todayHit };
}
