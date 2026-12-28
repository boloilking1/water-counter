import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  type Bottle,
  type Sip,
  type MonthlyDayData,
  calculateDailyStats,
  getAverageSipMl,
  getWeeklyChartData,
  getWeeklySummary,
  getMonthlyCalendarData,
  getHydrationStreak,
  getTodayPacing,
  getTodayTimeBuckets,
  groupSipsByBottle,
  toLocalDateStr,
} from './lib/calculations';
import {
  createLocalId,
  enqueueOp,
  fetchRemoteData,
  flushSyncQueue,
  loadCache,
  loadDailyGoal,
  loadDiscardedIds,
  loadQueue,
  saveCache,
  saveDailyGoal,
  saveDiscardedIds,
} from './lib/storage';
import {
  Droplet,
  RotateCcw,
  Plus,
  Minus,
  BarChart2,
  AlertCircle,
  Sparkles,
  Trash2,
  Clock,
  Check,
  WifiOff,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Flame,
  Target,
  X,
} from 'lucide-react';
import confetti from 'canvas-confetti';

const BOTTLE_PRESETS = [
  { label: '330 ml', value: 330, desc: 'Lattina / Mini' },
  { label: '500 ml', value: 500, desc: 'Bottiglietta' },
  { label: '750 ml', value: 750, desc: 'Borraccia' },
  { label: '1 Litro', value: 1000, desc: 'Media' },
  { label: '1,5 Litri', value: 1500, desc: 'Standard' },
  { label: '2 Litri', value: 2000, desc: 'Grande' },
];

const MAX_ACTIVE_BOTTLES = 2;

const formatLiters = (liters: number) => `${liters.toFixed(2).replace('.', ',')} L`;

const formatBottleSize = (ml: number) => {
  if (ml === 1000) return '1 Litro';
  if (ml >= 1000) return `${(ml / 1000).toString().replace('.', ',')} Litri`;
  return `${ml} ml`;
};

const formatBottleShort = (ml: number) => {
  if (ml >= 1000) return `${(ml / 1000).toString().replace('.', ',')} L`;
  return `${ml} ml`;
};

const formatInterval = (minutes: number) => {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
};

const getDiffMinutes = (isoString: string) =>
  Math.max(0, Math.floor((Date.now() - new Date(isoString).getTime()) / 60000));

const formatRelativeTime = (isoString: string) => {
  const diffMinutes = getDiffMinutes(isoString);
  const timeStr = new Date(isoString).toLocaleTimeString('it-IT', {
    hour: '2-digit',
    minute: '2-digit',
  });

  if (diffMinutes < 1) return `${timeStr} (proprio ora)`;
  if (diffMinutes === 1) return `${timeStr} (1 min fa)`;
  if (diffMinutes < 60) return `${timeStr} (${diffMinutes} min fa)`;
  const hours = Math.floor(diffMinutes / 60);
  return `${timeStr} (${hours} ${hours === 1 ? 'ora' : 'ore'} fa)`;
};

function getInitialUserId(): string {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('u');
  if (fromUrl) {
    try {
      localStorage.setItem('sorsi_user', fromUrl);
    } catch {
      // Ignora errori storage
    }
    return fromUrl;
  }
  try {
    return localStorage.getItem('sorsi_user') || 'Miele';
  } catch {
    return 'Miele';
  }
}

interface ToastState {
  id: number;
  message: string;
  undoSipId?: string;
}

interface FloatingPop {
  id: number;
  label: string;
}

export default function App() {
  const [userId] = useState<string>(getInitialUserId);
  const initialCache = useMemo(() => loadCache(userId), [userId]);

  const [allBottles, setAllBottles] = useState<Bottle[]>(initialCache.bottles);
  const [allSips, setAllSips] = useState<Sip[]>(initialCache.sips);
  const [dailyGoal, setDailyGoal] = useState<number>(() => loadDailyGoal(userId));
  const [discardedIds, setDiscardedIds] = useState<Set<string>>(() => loadDiscardedIds(userId));
  const [pendingCount, setPendingCount] = useState<number>(() => loadQueue(userId).length);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  const [selectedBottleId, setSelectedBottleId] = useState<string | null>(() => {
    const active = initialCache.bottles.filter((b) => b.is_active);
    if (active.length === 0) return null;
    const latestActiveSip = initialCache.sips.find((s) =>
      active.some((b) => b.id === s.bottle_id)
    );
    return latestActiveSip ? latestActiveSip.bottle_id : active[0].id;
  });

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isNewModalOpen, setIsNewModalOpen] = useState(false);
  const [customSizeInput, setCustomSizeInput] = useState('');
  const [bottleToClose, setBottleToClose] = useState<Bottle | null>(null);
  const [activeTab, setActiveTab] = useState<'home' | 'recap'>('home');
  const [toast, setToast] = useState<ToastState | null>(null);
  const [floatingPops, setFloatingPops] = useState<FloatingPop[]>([]);
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
  const [confirmResetStep, setConfirmResetStep] = useState(false);
  const [recapView, setRecapView] = useState<'week' | 'month'>('week');
  const [monthOffset, setMonthOffset] = useState<number>(0);
  const [selectedMonthDay, setSelectedMonthDay] = useState<MonthlyDayData | null>(null);
  const [, setTick] = useState(0);

  const lastTapRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const popSeqRef = useRef(0);
  const hapticLabelRef = useRef<HTMLLabelElement | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const showToast = useCallback((message: string, undoSipId?: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    const id = Date.now();
    setToast({ id, message, undoSipId });
    toastTimerRef.current = window.setTimeout(() => {
      setToast((curr) => (curr && curr.id === id ? null : curr));
    }, 4000);
  }, []);

  const triggerHaptic = useCallback(() => {
    try {
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate(25);
      }
    } catch {
      // Ignora su browser non supportati
    }
    // Haptic nativo iOS 18+ tramite checkbox switch nascosto
    try {
      hapticLabelRef.current?.click();
    } catch {
      // Fallback silenzioso
    }
  }, []);

  const syncWithRemote = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (isMountedRef.current) {
        setIsOnline(false);
        setPendingCount(loadQueue(userId).length);
      }
      return;
    }

    const flushResult = await flushSyncQueue(userId);
    if (!isMountedRef.current) return;
    setPendingCount(flushResult.remaining);

    if (flushResult.remaining > 0) {
      // Non sovrascrivere lo stato ottimistico locale finché la coda non è vuota
      return;
    }

    try {
      const remote = await fetchRemoteData(userId);
      if (!isMountedRef.current) return;
      // Verifica che nel frattempo non siano state aggiunte nuove operazioni locali
      if (loadQueue(userId).length > 0) return;

      setAllBottles(remote.bottles);
      setAllSips(remote.sips);
      saveCache(userId, { bottles: remote.bottles, sips: remote.sips });
      if (remote.settings) {
        setDailyGoal(remote.settings.daily_goal_liters);
        saveDailyGoal(userId, remote.settings.daily_goal_liters);
        const syncedDiscarded = new Set(remote.settings.discarded_bottle_ids);
        setDiscardedIds(syncedDiscarded);
        saveDiscardedIds(userId, syncedDiscarded);
      }
      setErrorMessage(null);
      setSelectedBottleId((prev) => {
        const active = remote.bottles.filter((b) => b.is_active);
        if (active.length === 0) return null;
        if (prev && active.some((b) => b.id === prev)) return prev;
        const latestActiveSip = remote.sips.find((s) =>
          active.some((b) => b.id === s.bottle_id)
        );
        return latestActiveSip ? latestActiveSip.bottle_id : active[0].id;
      });
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      const message = err instanceof Error ? err.message : 'Errore nel caricamento';
      // Mostra l'errore solo se non abbiamo già dati locali utilizzabili
      if (loadCache(userId).bottles.length === 0) {
        setErrorMessage(`Errore database: ${message}`);
      }
    }
  }, [userId]);

  // Sincronizza al mount, quando torna la rete e quando la PWA torna in primo piano
  useEffect(() => {
    const initialSyncTimer = window.setTimeout(() => {
      void syncWithRemote();
    }, 0);

    const handleOnline = () => {
      setIsOnline(true);
      void syncWithRemote();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        setTick((t) => t + 1);
        void syncWithRemote();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearTimeout(initialSyncTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [syncWithRemote]);

  // Aggiorna tempo relativo e ritmo ogni 30 secondi
  useEffect(() => {
    const interval = window.setInterval(() => {
      setTick((t) => t + 1);
    }, 30000);
    return () => window.clearInterval(interval);
  }, []);

  const persistLocalState = useCallback(
    (bottles: Bottle[], sips: Sip[]) => {
      setAllBottles(bottles);
      setAllSips(sips);
      saveCache(userId, { bottles, sips });
    },
    [userId]
  );

  const enqueueAndFlush = useCallback(
    (op: Parameters<typeof enqueueOp>[1]) => {
      const nextQueue = enqueueOp(userId, op);
      setPendingCount(nextQueue.length);

      if (typeof navigator !== 'undefined' && navigator.onLine) {
        void flushSyncQueue(userId).then((res) => {
          if (isMountedRef.current) {
            setPendingCount(res.remaining);
          }
        });
      }
    },
    [userId]
  );

  const todayStr = toLocalDateStr(new Date());

  const activeBottles = useMemo(
    () =>
      allBottles
        .filter((b) => b.is_active)
        .sort(
          (a, b) =>
            new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
        ),
    [allBottles]
  );

  const selectedBottle = useMemo(() => {
    if (activeBottles.length === 0) return null;
    return activeBottles.find((b) => b.id === selectedBottleId) ?? activeBottles[0];
  }, [activeBottles, selectedBottleId]);

  const sipsByBottle = useMemo(() => groupSipsByBottle(allSips), [allSips]);

  const avgSip = useMemo(
    () => getAverageSipMl(allBottles, allSips, discardedIds),
    [allBottles, allSips, discardedIds]
  );

  const selectedBottleAvgSip = useMemo(
    () =>
      selectedBottle
        ? getAverageSipMl(allBottles, allSips, discardedIds, selectedBottle.size_ml)
        : avgSip,
    [allBottles, allSips, discardedIds, selectedBottle, avgSip]
  );

  const todayStats = useMemo(
    () => calculateDailyStats(allBottles, allSips, todayStr, discardedIds),
    [allBottles, allSips, todayStr, discardedIds]
  );

  const weeklyData = useMemo(
    () => getWeeklyChartData(allBottles, allSips, discardedIds),
    [allBottles, allSips, discardedIds]
  );

  const weeklySummary = useMemo(
    () => getWeeklySummary(weeklyData, todayStr),
    [weeklyData, todayStr]
  );

  const streak = useMemo(
    () => getHydrationStreak(allBottles, allSips, dailyGoal, todayStr, discardedIds),
    [allBottles, allSips, dailyGoal, todayStr, discardedIds]
  );

  const monthlyData = useMemo(() => {
    const [y, m] = todayStr.split('-').map(Number);
    const ref = new Date(y, m - 1 + monthOffset, 1);
    return getMonthlyCalendarData(
      allBottles,
      allSips,
      ref.getFullYear(),
      ref.getMonth(),
      dailyGoal,
      discardedIds,
      todayStr
    );
  }, [allBottles, allSips, todayStr, monthOffset, dailyGoal, discardedIds]);

  const todayTimeBuckets = useMemo(
    () => getTodayTimeBuckets(allSips, todayStr),
    [allSips, todayStr]
  );

  const pacing = getTodayPacing(todayStats.liters, dailyGoal);

  const activeBottleSips = selectedBottle
    ? (sipsByBottle.get(selectedBottle.id)?.length ?? 0)
    : 0;

  const estimatedMlConsumed = selectedBottle
    ? Math.min(selectedBottle.size_ml, activeBottleSips * selectedBottleAvgSip)
    : 0;

  const bottleProgressPct = selectedBottle
    ? Math.min(100, Math.round((estimatedMlConsumed / selectedBottle.size_ml) * 100))
    : 0;

  const dailyProgressPct =
    dailyGoal > 0 ? Math.min(100, Math.round((todayStats.liters / dailyGoal) * 100)) : 0;

  const lastTodaySip = useMemo(
    () => allSips.find((s) => toLocalDateStr(s.created_at) === todayStr) ?? null,
    [allSips, todayStr]
  );

  const lastSipDiffMinutes = lastTodaySip ? getDiffMinutes(lastTodaySip.created_at) : null;

  const lastSipUrgencyClass =
    lastSipDiffMinutes === null || lastSipDiffMinutes < 45
      ? {
          pill: 'bg-white border-neutral-200/80 text-neutral-500',
          icon: 'text-neutral-400',
          time: 'text-neutral-800',
        }
      : lastSipDiffMinutes < 90
        ? {
            pill: 'bg-amber-50 border-amber-200 text-amber-800',
            icon: 'text-amber-500',
            time: 'text-amber-900',
          }
        : {
            pill: 'bg-rose-50 border-rose-200 text-rose-700',
            icon: 'text-rose-500',
            time: 'text-rose-800',
          };

  const recentClosedBottles = useMemo(
    () =>
      allBottles
        .filter((b) => !b.is_active)
        .sort(
          (a, b) =>
            new Date(b.finished_at ?? b.started_at).getTime() -
            new Date(a.finished_at ?? a.started_at).getTime()
        )
        .slice(0, 5),
    [allBottles]
  );

  const completedBottlesCount = allBottles.filter(
    (b) => !b.is_active && !discardedIds.has(b.id)
  ).length;
  const discardedBottlesCount = allBottles.filter(
    (b) => !b.is_active && discardedIds.has(b.id)
  ).length;

  const visibleActiveBottles = activeBottles.slice(0, 2);
  const hasDuplicateActiveSize =
    visibleActiveBottles.length === 2 &&
    visibleActiveBottles[0].size_ml === visibleActiveBottles[1].size_ml;

  // Azioni
  const handleDrink = () => {
    const now = Date.now();
    if (now - lastTapRef.current < 350) return; // Anti doppio-tap
    lastTapRef.current = now;

    if (!selectedBottle) {
      setIsNewModalOpen(true);
      return;
    }

    triggerHaptic();

    const newSip: Sip = {
      id: createLocalId(),
      bottle_id: selectedBottle.id,
      user_id: userId,
      created_at: new Date().toISOString(),
    };

    const nextSips = [newSip, ...allSips];
    persistLocalState(allBottles, nextSips);
    enqueueAndFlush({ type: 'insert_sip', sip: newSip });

    // Micro-animazione +~XX ml sopra la goccia
    const popId = ++popSeqRef.current;
    const popLabel = `+~${selectedBottleAvgSip} ml`;
    setFloatingPops((prev) => [...prev, { id: popId, label: popLabel }]);
    window.setTimeout(() => {
      setFloatingPops((prev) => prev.filter((p) => p.id !== popId));
    }, 900);

    showToast('Sorso registrato', newSip.id);
  };

  const handleDeleteSip = (sipId: string, toastText = 'Sorso annullato') => {
    const exists = allSips.some((s) => s.id === sipId);
    if (!exists) return;

    const nextSips = allSips.filter((s) => s.id !== sipId);
    persistLocalState(allBottles, nextSips);
    enqueueAndFlush({ type: 'delete_sip', id: sipId });
    showToast(toastText);
  };

  const handleUndo = () => {
    if (allSips.length === 0) return;
    handleDeleteSip(allSips[0].id);
  };

  const startNewBottle = (sizeMl: number) => {
    if (activeBottles.length >= MAX_ACTIVE_BOTTLES) return;
    const clampedSize = Math.round(Math.min(5000, Math.max(100, sizeMl)));

    const newBottle: Bottle = {
      id: createLocalId(),
      user_id: userId,
      size_ml: clampedSize,
      is_active: true,
      started_at: new Date().toISOString(),
      finished_at: null,
    };

    const nextBottles = [newBottle, ...allBottles];
    persistLocalState(nextBottles, allSips);
    setSelectedBottleId(newBottle.id);
    setIsNewModalOpen(false);
    setCustomSizeInput('');
    enqueueAndFlush({ type: 'upsert_bottle', bottle: newBottle });
    showToast(`Aperta bottiglia da ${formatBottleSize(clampedSize)}`);
  };

  const handleCustomBottleSubmit = () => {
    const parsed = Number(customSizeInput.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed < 100 || parsed > 5000) return;
    startNewBottle(parsed);
  };

  const closeBottle = (bottle: Bottle, completed: boolean) => {
    const finishedAt = new Date().toISOString();
    const nextBottles = allBottles.map((b) =>
      b.id === bottle.id ? { ...b, is_active: false, finished_at: finishedAt } : b
    );

    const nextDiscarded = new Set(discardedIds);
    if (completed) {
      nextDiscarded.delete(bottle.id);
    } else {
      nextDiscarded.add(bottle.id);
    }

    setDiscardedIds(nextDiscarded);
    saveDiscardedIds(userId, nextDiscarded);
    persistLocalState(nextBottles, allSips);
    enqueueAndFlush({ type: 'close_bottle', id: bottle.id, finished_at: finishedAt });
    enqueueAndFlush({
      type: 'upsert_settings',
      userId,
      daily_goal_liters: dailyGoal,
      discarded_bottle_ids: Array.from(nextDiscarded),
    });

    const remainingActive = nextBottles.filter((b) => b.is_active);
    setSelectedBottleId(remainingActive.length > 0 ? remainingActive[0].id : null);
    setBottleToClose(null);

    if (completed) {
      try {
        confetti({ particleCount: 50, spread: 60, origin: { y: 0.7 } });
      } catch {
        // Fallback silenzioso
      }
      showToast('Bottiglia completata!');
    } else {
      showToast('Chiusa (esclusa dalla media)');
    }
  };

  const adjustDailyGoal = (delta: number) => {
    const next = Math.min(5.0, Math.max(0.5, Number((dailyGoal + delta).toFixed(2))));
    setDailyGoal(next);
    saveDailyGoal(userId, next);
    enqueueAndFlush({
      type: 'upsert_settings',
      userId,
      daily_goal_liters: next,
      discarded_bottle_ids: Array.from(discardedIds),
    });
  };

  const handleResetData = () => {
    if (!confirmResetStep) {
      setConfirmResetStep(true);
      return;
    }

    const emptySet = new Set<string>();
    setDiscardedIds(emptySet);
    saveDiscardedIds(userId, emptySet);
    persistLocalState([], []);
    setSelectedBottleId(null);
    setConfirmResetStep(false);
    setIsAdvancedOpen(false);
    enqueueAndFlush({ type: 'reset_all', userId });
    showToast('Dati azzerati');
  };

  const chartMaxLiters = Math.max(
    ...weeklyData.map((x) => x.liters),
    dailyGoal,
    2.0
  );
  const goalLinePct = Math.min(100, Math.round((dailyGoal / chartMaxLiters) * 100));
  const maxBucket = Math.max(
    todayTimeBuckets.morning,
    todayTimeBuckets.afternoon,
    todayTimeBuckets.evening,
    1
  );

  return (
    <div className="max-w-md mx-auto h-[100dvh] max-h-[100dvh] flex flex-col justify-between px-5 pt-[max(1.25rem,env(safe-area-inset-top))] pb-[max(1.25rem,env(safe-area-inset-bottom))] bg-[#F7F7F6] text-[#222222] select-none overflow-hidden relative">
      {/* Switch nascosto per haptic nativo iOS 18+ */}
      <label ref={hapticLabelRef} className="sr-only" aria-hidden="true">
        <input
          type="checkbox"
          tabIndex={-1}
          {...({ switch: '' } as Record<string, string>)}
        />
      </label>

      {/* Header */}
      <header className="flex justify-between items-center pt-1 shrink-0 gap-2">
        <div className="min-w-0">
          <span className="text-xs font-semibold text-neutral-400 uppercase tracking-wider">
            {new Date().toLocaleDateString('it-IT', {
              weekday: 'long',
              day: 'numeric',
              month: 'short',
            })}
          </span>
          <h1 className="text-2xl font-bold tracking-tight">Sorsi d'Acqua</h1>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {(!isOnline || pendingCount > 0) && (
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold rounded-full border ${
                !isOnline
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-sky-50 border-sky-200 text-sky-700'
              }`}
            >
              {!isOnline ? (
                <WifiOff className="w-3 h-3" />
              ) : (
                <RefreshCw className="w-3 h-3 animate-spin" />
              )}
              {!isOnline
                ? pendingCount > 0
                  ? `Offline · ${pendingCount}`
                  : 'Offline'
                : `Sync · ${pendingCount}`}
            </span>
          )}
          {streak.currentStreak > 0 && (
            <span
              title="Giorni consecutivi con obiettivo raggiunto"
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold rounded-full border shadow-sm ${
                streak.todayHit
                  ? 'bg-amber-50 border-amber-200 text-amber-700'
                  : 'bg-white border-neutral-200/80 text-neutral-700'
              }`}
            >
              <Flame
                className={`w-3.5 h-3.5 ${
                  streak.todayHit
                    ? 'text-orange-500 fill-orange-400'
                    : 'text-amber-500 fill-amber-400/40'
                }`}
              />
              {streak.currentStreak}
            </span>
          )}
          <span className="px-3.5 py-1 bg-white border border-neutral-200/80 shadow-sm text-neutral-800 text-xs font-bold rounded-full">
            {userId}
          </span>
        </div>
      </header>

      {errorMessage && (
        <div className="bg-red-50 text-red-700 p-3 rounded-2xl flex items-center gap-2 text-xs border border-red-200 my-1 shrink-0">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* TAB REGISTRA */}
      {activeTab === 'home' && (
        <main className="flex-1 flex flex-col justify-around py-2 overflow-hidden">
          {/* Card Bottiglia */}
          <section className="bg-white rounded-3xl p-5 shadow-[0_8px_30px_rgba(0,0,0,0.06)] border border-neutral-100">
            {/* Switcher 2 bottiglie: visibile SOLO quando ce ne sono almeno 2 aperte */}
            {visibleActiveBottles.length >= 2 && (
              <div className="flex gap-2 mb-3.5 p-1 bg-neutral-100 rounded-2xl">
                {visibleActiveBottles.map((b) => {
                  const isSelected = selectedBottle?.id === b.id;
                  const bSips = sipsByBottle.get(b.id)?.length ?? 0;
                  return (
                    <button
                      key={b.id}
                      onClick={() => setSelectedBottleId(b.id)}
                      className={`flex-1 py-1.5 px-2 rounded-xl text-xs font-bold transition-all ${
                        isSelected
                          ? 'bg-white text-neutral-900 shadow-sm'
                          : 'text-neutral-500'
                      }`}
                    >
                      {formatBottleShort(b.size_ml)}
                      {hasDuplicateActiveSize ? ` · ${bSips} sorsi` : ''}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex justify-between items-start gap-2">
              <div
                onClick={() => {
                  if (!selectedBottle) setIsNewModalOpen(true);
                }}
                className={!selectedBottle ? 'cursor-pointer flex-1' : 'flex-1'}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="inline-block px-2.5 py-0.5 bg-neutral-100 text-neutral-600 text-[11px] font-semibold rounded-full">
                    {selectedBottle
                      ? activeBottles.length >= 2
                        ? 'Bottiglia attiva'
                        : `Bottiglia #${allBottles.length}`
                      : 'Nessuna bottiglia'}
                  </span>
                  {selectedBottle && bottleProgressPct >= 90 && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-700 bg-sky-50 px-2 py-0.5 rounded-full">
                      <Sparkles className="w-3 h-3" /> Quasi finita!
                    </span>
                  )}
                </div>
                <h2 className="text-2xl font-extrabold mt-1 text-neutral-900">
                  {selectedBottle
                    ? formatBottleSize(selectedBottle.size_ml)
                    : 'Inizia nuova bottiglia'}
                </h2>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {selectedBottle && (
                  <button
                    onClick={() => setBottleToClose(selectedBottle)}
                    className="h-9 px-3 rounded-xl bg-sky-50 text-sky-700 text-xs font-bold inline-flex items-center gap-1 active:scale-95 transition-transform"
                  >
                    <Check className="w-3.5 h-3.5" />
                    Finita
                  </button>
                )}
                <button
                  onClick={() => setIsNewModalOpen(true)}
                  title="Nuova bottiglia"
                  className="w-9 h-9 rounded-xl bg-neutral-100 text-neutral-700 flex items-center justify-center active:scale-95 transition-transform"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Barra di avanzamento bottiglia selezionata */}
            {selectedBottle && (
              <div className="space-y-1.5 mt-3">
                <div className="flex justify-between text-xs font-medium text-neutral-400">
                  <span>{activeBottleSips} sorsi su questa</span>
                  <span>~{bottleProgressPct}%</span>
                </div>
                <div className="w-full h-2.5 bg-neutral-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-cyan-400 to-sky-500 transition-all duration-300 rounded-full"
                    style={{ width: `${bottleProgressPct}%` }}
                  />
                </div>
              </div>
            )}

            {/* Progresso giornaliero */}
            <div className="mt-3.5 pt-3 border-t border-neutral-100 space-y-2">
              <div className="flex justify-between items-baseline text-sm">
                <div>
                  <span className="text-[11px] text-neutral-400 block font-medium">
                    Oggi
                  </span>
                  <span className="font-bold text-base text-neutral-900">
                    {formatLiters(todayStats.liters)}
                  </span>
                  <span className="text-xs font-semibold text-neutral-400 ml-1">
                    / {formatLiters(dailyGoal)}
                  </span>
                </div>
                <div className="text-right">
                  <span className="text-[11px] text-neutral-400 block font-medium">
                    Sorsi oggi
                  </span>
                  <span className="font-bold text-base text-neutral-900">
                    {todayStats.sipsCount} {todayStats.sipsCount === 1 ? 'volta' : 'volte'}
                  </span>
                </div>
              </div>

              <div className="w-full h-1.5 bg-neutral-100 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    dailyProgressPct >= 100 ? 'bg-emerald-500' : 'bg-sky-500'
                  }`}
                  style={{ width: `${dailyProgressPct}%` }}
                />
              </div>

              {pacing && (
                <p
                  className={`text-[11px] font-medium ${
                    pacing.status === 'ahead'
                      ? 'text-emerald-600'
                      : pacing.status === 'behind'
                        ? 'text-amber-600'
                        : 'text-neutral-500'
                  }`}
                >
                  {pacing.status === 'ahead'
                    ? `In anticipo di ~${pacing.deltaMl} ml`
                    : pacing.status === 'behind'
                      ? `Indietro di ~${Math.abs(pacing.deltaMl)} ml`
                      : 'In pari con il ritmo'}
                  {' · '}
                  <span className="text-neutral-400">
                    stima ~{formatLiters(pacing.projectedLiters)}
                  </span>
                </p>
              )}
            </div>
          </section>

          {/* Area Azione: Goccia + Tasto Annulla */}
          <section className="flex flex-col items-center my-1">
            <div className="relative flex items-center justify-center w-full">
              <button
                onClick={handleUndo}
                disabled={allSips.length === 0}
                title="Annulla ultimo sorso"
                className="absolute left-4 bottom-4 w-12 h-12 rounded-full bg-white border border-neutral-200 shadow-sm flex items-center justify-center text-neutral-600 active:scale-90 disabled:opacity-30 disabled:pointer-events-none transition-transform"
              >
                <RotateCcw className="w-5 h-5" />
              </button>

              {/* Micro-animazioni +~XX ml */}
              {floatingPops.map((pop) => (
                <span
                  key={pop.id}
                  className="pointer-events-none absolute -top-2 left-1/2 z-20 px-2.5 py-1 rounded-full bg-sky-600 text-white text-xs font-extrabold shadow-md animate-float-up"
                >
                  {pop.label}
                </span>
              ))}

              {/* Goccia d'azione principale */}
              <button
                onClick={handleDrink}
                style={{ borderRadius: '50% 50% 50% 50% / 60% 60% 40% 40%' }}
                className="w-48 h-56 bg-gradient-to-b from-cyan-400 via-sky-500 to-blue-600 text-white flex flex-col items-center justify-center shadow-[0_18px_35px_rgba(14,165,233,0.35)] active:scale-95 transition-transform duration-100 relative overflow-hidden group"
              >
                <div className="w-14 h-14 rounded-full bg-white/20 backdrop-blur-sm flex items-center justify-center mb-2 group-active:scale-110 transition-transform">
                  <Plus className="w-8 h-8 text-white" />
                </div>
                <span className="text-xl font-extrabold tracking-tight">Ho bevuto</span>
              </button>
            </div>

            {/* Pill Ultimo sorso con urgenza colore */}
            {lastTodaySip && (
              <div
                className={`flex items-center gap-2 mt-4 px-4 py-1.5 border rounded-full text-xs shadow-sm transition-colors ${lastSipUrgencyClass.pill}`}
              >
                <Clock className={`w-3.5 h-3.5 shrink-0 ${lastSipUrgencyClass.icon}`} />
                <span>Ultimo sorso:</span>
                <strong className={`font-semibold ${lastSipUrgencyClass.time}`}>
                  {formatRelativeTime(lastTodaySip.created_at)}
                </strong>
              </div>
            )}
          </section>
        </main>
      )}

      {/* TAB RECAP */}
      {activeTab === 'recap' && (
        <main className="flex-1 py-3 flex flex-col gap-3.5 overflow-y-auto pr-0.5">
          {/* Card Obiettivo giornaliero modificabile */}
          <section className="bg-white rounded-3xl p-4 shadow-sm border border-neutral-100 flex items-center justify-between shrink-0">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-sky-50 text-sky-600 flex items-center justify-center">
                <Target className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-xs font-bold text-neutral-400 uppercase tracking-wider">
                  Obiettivo giornaliero
                </h3>
                <p className="text-lg font-extrabold text-neutral-900">
                  {formatLiters(dailyGoal)}
                </p>
                {streak.currentStreak > 0 && (
                  <p className="text-[11px] font-semibold text-amber-700 inline-flex items-center gap-1 mt-0.5">
                    <Flame className="w-3 h-3 text-orange-500 fill-orange-400" />
                    Serie attiva: {streak.currentStreak}{' '}
                    {streak.currentStreak === 1 ? 'giorno' : 'giorni'}
                  </p>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => adjustDailyGoal(-0.25)}
                disabled={dailyGoal <= 0.5}
                aria-label="Riduci obiettivo"
                className="w-9 h-9 rounded-xl bg-neutral-100 text-neutral-800 flex items-center justify-center active:scale-90 disabled:opacity-30 transition-transform"
              >
                <Minus className="w-4 h-4" />
              </button>
              <button
                onClick={() => adjustDailyGoal(0.25)}
                disabled={dailyGoal >= 5.0}
                aria-label="Aumenta obiettivo"
                className="w-9 h-9 rounded-xl bg-neutral-900 text-white flex items-center justify-center active:scale-90 disabled:opacity-30 transition-transform"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
          </section>

          {/* Card Grafico Settimanale / Mese */}
          <section className="bg-white rounded-3xl p-5 shadow-sm border border-neutral-100 shrink-0">
            <div className="flex justify-center mb-4">
              <div className="inline-flex p-1 bg-neutral-100 rounded-full">
                <button
                  onClick={() => setRecapView('week')}
                  className={`px-3.5 py-1 rounded-full text-xs font-bold transition-all ${
                    recapView === 'week'
                      ? 'bg-white text-neutral-900 shadow-sm'
                      : 'text-neutral-500'
                  }`}
                >
                  7 giorni
                </button>
                <button
                  onClick={() => {
                    setRecapView('month');
                    setSelectedMonthDay(null);
                  }}
                  className={`px-3.5 py-1 rounded-full text-xs font-bold transition-all ${
                    recapView === 'month'
                      ? 'bg-white text-neutral-900 shadow-sm'
                      : 'text-neutral-500'
                  }`}
                >
                  Mese
                </button>
              </div>
            </div>

            {recapView === 'week' ? (
              <>
                <div className="flex justify-between items-center mb-4 gap-2">
                  <div>
                    <h3 className="text-xs font-bold text-neutral-400 uppercase tracking-wider">
                      Ultimi 7 Giorni
                    </h3>
                    <p className="text-xl font-bold mt-0.5">
                      {formatLiters(weeklySummary.totalLiters)} totali
                    </p>
                  </div>
                  <span className="text-[11px] bg-neutral-100 text-neutral-600 px-2.5 py-1 rounded-full font-semibold whitespace-nowrap">
                    Media attiva: {formatLiters(weeklySummary.activeDaysAvgLiters)} / g
                  </span>
                </div>

                <div className="pt-1 border-b border-neutral-100 pb-2 space-y-1.5">
                  {/* Riga etichette numeriche */}
                  <div className="flex justify-between">
                    {weeklyData.map((d, i) => (
                      <div key={i} className="flex-1 text-center">
                        <span className="text-[10px] text-neutral-400 font-semibold h-3.5 inline-block">
                          {d.liters > 0 ? d.liters.toFixed(1).replace('.', ',') : ''}
                        </span>
                      </div>
                    ))}
                  </div>

                  {/* Zona barre con linea obiettivo allineata esattamente ad h-20 */}
                  <div className="relative h-20 flex justify-between items-end">
                    <div
                      className="pointer-events-none absolute left-0 right-0 border-t border-dashed border-sky-400/70 z-0"
                      style={{ bottom: `${goalLinePct}%` }}
                      aria-hidden="true"
                    />
                    {weeklyData.map((d, i) => {
                      const heightPct = Math.min(
                        100,
                        Math.round((d.liters / chartMaxLiters) * 100)
                      );
                      const isToday = d.date === todayStr;
                      const hitGoal = d.liters >= dailyGoal;

                      return (
                        <div
                          key={i}
                          className="flex-1 flex justify-center h-full relative z-10"
                        >
                          <div className="w-5 bg-neutral-100 rounded-full h-20 flex items-end justify-center overflow-hidden">
                            <div
                              className={`w-full rounded-full transition-all duration-300 ${
                                hitGoal
                                  ? 'bg-emerald-500'
                                  : isToday
                                    ? 'bg-sky-500'
                                    : 'bg-neutral-800'
                              }`}
                              style={{
                                height: `${d.liters > 0 ? Math.max(8, heightPct) : 0}%`,
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Riga etichette giorni */}
                  <div className="flex justify-between">
                    {weeklyData.map((d, i) => {
                      const isToday = d.date === todayStr;
                      return (
                        <div key={i} className="flex-1 text-center">
                          <span
                            className={`text-xs font-bold uppercase ${
                              isToday ? 'text-sky-500' : 'text-neutral-400'
                            }`}
                          >
                            {d.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between mb-3">
                  <button
                    onClick={() => {
                      setMonthOffset((o) => Math.max(-2, o - 1));
                      setSelectedMonthDay(null);
                    }}
                    disabled={monthOffset <= -2}
                    aria-label="Mese precedente"
                    className="w-8 h-8 rounded-xl bg-neutral-100 text-neutral-700 flex items-center justify-center disabled:opacity-30 active:scale-90 transition-transform"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  <div className="text-center">
                    <h3 className="text-sm font-extrabold text-neutral-900">
                      {monthlyData.monthLabel}
                    </h3>
                    <p className="text-[11px] font-medium text-neutral-400">
                      {formatLiters(monthlyData.totalLiters)} ·{' '}
                      {monthlyData.goalHitDays}{' '}
                      {monthlyData.goalHitDays === 1 ? 'giorno ok' : 'giorni ok'}
                    </p>
                  </div>
                  <button
                    onClick={() => {
                      setMonthOffset((o) => Math.min(0, o + 1));
                      setSelectedMonthDay(null);
                    }}
                    disabled={monthOffset >= 0}
                    aria-label="Mese successivo"
                    className="w-8 h-8 rounded-xl bg-neutral-100 text-neutral-700 flex items-center justify-center disabled:opacity-30 active:scale-90 transition-transform"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>

                <div className="flex justify-center mb-3">
                  <span className="text-[11px] bg-neutral-100 text-neutral-600 px-2.5 py-1 rounded-full font-semibold">
                    Media attiva: {formatLiters(monthlyData.activeDaysAvgLiters)} / g
                  </span>
                </div>

                {/* Intestazione giorni L-D */}
                <div className="grid grid-cols-7 gap-1.5 mb-1.5">
                  {['L', 'M', 'M', 'G', 'V', 'S', 'D'].map((label, idx) => (
                    <span
                      key={idx}
                      className="text-[10px] font-bold text-neutral-400 text-center"
                    >
                      {label}
                    </span>
                  ))}
                </div>

                {/* Griglia heatmap mensile */}
                <div className="grid grid-cols-7 gap-1.5">
                  {Array.from({ length: monthlyData.startWeekdayOffset }).map((_, idx) => (
                    <div key={`empty-${idx}`} className="aspect-square" />
                  ))}
                  {monthlyData.days.map((day) => {
                    const ratio = dailyGoal > 0 ? day.liters / dailyGoal : 0;
                    const isSelected = selectedMonthDay?.date === day.date;

                    let cellClass = 'bg-neutral-100 text-neutral-400';
                    if (day.isFuture) {
                      cellClass = 'bg-transparent text-neutral-300';
                    } else if (day.liters >= dailyGoal && dailyGoal > 0) {
                      cellClass = 'bg-emerald-500 text-white';
                    } else if (ratio >= 0.5) {
                      cellClass = 'bg-sky-300 text-sky-950';
                    } else if (day.liters > 0) {
                      cellClass = 'bg-sky-100 text-sky-800';
                    }

                    return (
                      <button
                        key={day.date}
                        disabled={day.isFuture}
                        onClick={() =>
                          setSelectedMonthDay((curr) =>
                            curr?.date === day.date ? null : day
                          )
                        }
                        className={`aspect-square rounded-xl text-[11px] font-bold flex items-center justify-center transition-all ${cellClass} ${
                          day.isToday ? 'ring-2 ring-neutral-900/25' : ''
                        } ${isSelected ? 'ring-2 ring-neutral-900 scale-105' : ''}`}
                      >
                        {day.day}
                      </button>
                    );
                  })}
                </div>

                {/* Dettaglio giorno selezionato */}
                {selectedMonthDay && (
                  <div className="mt-3 pt-2.5 border-t border-neutral-100 text-xs text-center text-neutral-600 font-medium">
                    <strong className="text-neutral-900">
                      {new Date(
                        monthlyData.year,
                        monthlyData.month,
                        selectedMonthDay.day
                      ).toLocaleDateString('it-IT', {
                        day: 'numeric',
                        month: 'short',
                      })}
                    </strong>
                    {' · '}
                    <span>{formatLiters(selectedMonthDay.liters)}</span>
                    {' · '}
                    <span>
                      {selectedMonthDay.sips}{' '}
                      {selectedMonthDay.sips === 1 ? 'sorso' : 'sorsi'}
                    </span>
                  </div>
                )}
              </>
            )}
          </section>

          {/* Card Statistiche Idriche */}
          <section className="bg-white rounded-3xl p-5 shadow-sm border border-neutral-100 space-y-3.5 shrink-0">
            <h3 className="text-xs font-bold text-neutral-400 uppercase tracking-wider">
              Statistiche Idriche
            </h3>
            <div className="grid grid-cols-2 gap-2.5">
              <div className="p-3.5 bg-neutral-50 rounded-2xl">
                <span className="text-xs text-neutral-400 block font-medium">
                  Sorso medio
                </span>
                <span className="text-lg font-extrabold text-neutral-900 mt-0.5 block">
                  ~{avgSip} ml
                </span>
                <span className="text-[10px] text-neutral-400">
                  Calibrato senza outlier
                </span>
              </div>
              <div className="p-3.5 bg-neutral-50 rounded-2xl">
                <span className="text-xs text-neutral-400 block font-medium">
                  Intervallo oggi
                </span>
                <span className="text-lg font-extrabold text-neutral-900 mt-0.5 block">
                  {todayStats.avgIntervalMinutes !== null
                    ? `ogni ${formatInterval(todayStats.avgIntervalMinutes)}`
                    : '—'}
                </span>
                <span className="text-[10px] text-neutral-400">
                  Media tra due sorsi
                </span>
              </div>
              <div className="p-3.5 bg-neutral-50 rounded-2xl">
                <span className="text-xs text-neutral-400 block font-medium">
                  Bottiglie concluse
                </span>
                <span className="text-lg font-extrabold text-neutral-900 mt-0.5 block">
                  {completedBottlesCount}
                </span>
                <span className="text-[10px] text-neutral-400">
                  {discardedBottlesCount > 0
                    ? `${discardedBottlesCount} scartate`
                    : `${activeBottles.length} aperte`}
                </span>
              </div>
              <div className="p-3.5 bg-neutral-50 rounded-2xl">
                <span className="text-xs text-neutral-400 block font-medium">
                  Sorsi totali
                </span>
                <span className="text-lg font-extrabold text-neutral-900 mt-0.5 block">
                  {allSips.length}
                </span>
                <span className="text-[10px] text-neutral-400">
                  Ultimi 90 giorni
                </span>
              </div>
            </div>

            {/* Distribuzione fasce orarie di oggi */}
            <div className="pt-2 border-t border-neutral-100 space-y-2">
              <span className="text-[11px] font-bold text-neutral-400 uppercase tracking-wider block">
                Ritmo di oggi
              </span>
              {[
                { label: 'Mattina', hint: '00–12', count: todayTimeBuckets.morning },
                { label: 'Pomeriggio', hint: '13–18', count: todayTimeBuckets.afternoon },
                { label: 'Sera', hint: '19–23', count: todayTimeBuckets.evening },
              ].map((slot) => (
                <div key={slot.label} className="flex items-center gap-2.5 text-xs">
                  <span className="w-20 text-neutral-600 font-semibold shrink-0">
                    {slot.label}
                  </span>
                  <div className="flex-1 h-2 bg-neutral-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-sky-500 rounded-full transition-all duration-300"
                      style={{
                        width: `${
                          slot.count > 0 ? Math.max(10, (slot.count / maxBucket) * 100) : 0
                        }%`,
                      }}
                    />
                  </div>
                  <span className="w-8 text-right font-bold text-neutral-800">
                    {slot.count}
                  </span>
                </div>
              ))}
            </div>
          </section>

          {/* Bottiglie recenti */}
          {recentClosedBottles.length > 0 && (
            <section className="bg-white rounded-3xl p-5 shadow-sm border border-neutral-100 space-y-2.5 shrink-0">
              <h3 className="text-xs font-bold text-neutral-400 uppercase tracking-wider">
                Bottiglie recenti
              </h3>
              <div className="divide-y divide-neutral-100">
                {recentClosedBottles.map((b) => {
                  const sipsCount = sipsByBottle.get(b.id)?.length ?? 0;
                  const isDiscarded = discardedIds.has(b.id);
                  const mlPerSip = sipsCount > 0 ? Math.round(b.size_ml / sipsCount) : 0;
                  const dateLabel = new Date(
                    b.finished_at ?? b.started_at
                  ).toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });

                  return (
                    <div
                      key={b.id}
                      className="py-2.5 first:pt-1 last:pb-0 flex items-center justify-between text-xs"
                    >
                      <div>
                        <span className="font-bold text-neutral-900">
                          {formatBottleSize(b.size_ml)}
                        </span>
                        <span className="text-neutral-400 ml-2">
                          {dateLabel} · {sipsCount} sorsi
                        </span>
                      </div>
                      {isDiscarded ? (
                        <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 font-semibold text-[11px]">
                          Scartata
                        </span>
                      ) : (
                        <span className="font-semibold text-neutral-600">
                          {sipsCount > 0 ? `~${mlPerSip} ml/sorso` : '—'}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Opzioni avanzate (collassabile) */}
          <section className="bg-white rounded-3xl px-5 py-3 shadow-sm border border-neutral-100 shrink-0 mb-1">
            <button
              onClick={() => {
                setIsAdvancedOpen((open) => !open);
                setConfirmResetStep(false);
              }}
              className="w-full py-1.5 flex items-center justify-between text-xs font-bold text-neutral-500"
            >
              <span>Opzioni avanzate</span>
              {isAdvancedOpen ? (
                <ChevronUp className="w-4 h-4" />
              ) : (
                <ChevronDown className="w-4 h-4" />
              )}
            </button>

            {isAdvancedOpen && (
              <div className="pt-3 mt-2 border-t border-neutral-100 space-y-2">
                {!confirmResetStep ? (
                  <button
                    onClick={handleResetData}
                    className="w-full py-2.5 rounded-xl bg-red-50 text-red-600 text-xs font-bold flex items-center justify-center gap-1.5 active:scale-[0.98] transition-transform"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Azzera dati
                  </button>
                ) : (
                  <div className="space-y-2">
                    <p className="text-[11px] text-red-600 font-medium text-center">
                      Vuoi davvero eliminare tutti i sorsi e le bottiglie di {userId}?
                    </p>
                    <div className="flex gap-2">
                      <button
                        onClick={() => setConfirmResetStep(false)}
                        className="flex-1 py-2.5 rounded-xl bg-neutral-100 text-neutral-700 text-xs font-bold"
                      >
                        Annulla
                      </button>
                      <button
                        onClick={handleResetData}
                        className="flex-1 py-2.5 rounded-xl bg-red-600 text-white text-xs font-bold"
                      >
                        Elimina tutto
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </main>
      )}

      {/* Toast non invasivo (con Annulla opzionale) */}
      {toast && (
        <div className="fixed left-1/2 -translate-x-1/2 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-40 px-4 py-2.5 rounded-full bg-neutral-900 text-white text-xs font-semibold shadow-lg flex items-center gap-3 max-w-[90vw]">
          <span className="truncate">{toast.message}</span>
          {toast.undoSipId && (
            <button
              onClick={() => handleDeleteSip(toast.undoSipId!, 'Sorso annullato')}
              className="text-sky-300 font-extrabold uppercase tracking-wide shrink-0"
            >
              Annulla
            </button>
          )}
        </div>
      )}

      {/* Navigazione Bottom */}
      <nav className="bg-white rounded-full p-1.5 shadow-[0_4px_20px_rgba(0,0,0,0.08)] border border-neutral-100 flex justify-around items-center shrink-0">
        <button
          onClick={() => setActiveTab('home')}
          className={`flex-1 py-2.5 rounded-full text-xs font-bold flex items-center justify-center gap-2 transition-colors ${
            activeTab === 'home'
              ? 'bg-neutral-900 text-white'
              : 'text-neutral-500 hover:text-black'
          }`}
        >
          <Droplet className="w-4 h-4" />
          Registra
        </button>
        <button
          onClick={() => setActiveTab('recap')}
          className={`flex-1 py-2.5 rounded-full text-xs font-bold flex items-center justify-center gap-2 transition-colors ${
            activeTab === 'recap'
              ? 'bg-neutral-900 text-white'
              : 'text-neutral-500 hover:text-black'
          }`}
        >
          <BarChart2 className="w-4 h-4" />
          Recap
        </button>
      </nav>

      {/* Modale Nuova Bottiglia */}
      {isNewModalOpen && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end justify-center backdrop-blur-sm">
          <div className="bg-white w-full max-w-md rounded-t-[2.5rem] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-2xl max-h-[90dvh] overflow-y-auto">
            <div className="flex justify-between items-start mb-2">
              <h3 className="text-xl font-bold">Nuova bottiglia</h3>
              <button
                onClick={() => setIsNewModalOpen(false)}
                className="w-8 h-8 rounded-full bg-neutral-100 text-neutral-500 flex items-center justify-center"
                aria-label="Chiudi"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {activeBottles.length >= MAX_ACTIVE_BOTTLES ? (
              <div className="mb-5 space-y-3">
                <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl p-3 font-medium">
                  Hai già 2 bottiglie aperte: chiudine una prima di aprirne un'altra.
                </p>
                <div className="space-y-2">
                  {activeBottles.map((b) => {
                    const bSips = sipsByBottle.get(b.id)?.length ?? 0;
                    return (
                      <div
                        key={b.id}
                        className="p-3 rounded-2xl border border-neutral-200 flex items-center justify-between gap-2"
                      >
                        <div>
                          <span className="font-bold text-sm text-neutral-900 block">
                            {formatBottleSize(b.size_ml)}
                          </span>
                          <span className="text-[11px] text-neutral-400">
                            {bSips} sorsi registrati
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={() => closeBottle(b, false)}
                            className="px-2.5 py-1.5 rounded-xl bg-neutral-100 text-neutral-600 text-xs font-bold"
                          >
                            Scarta
                          </button>
                          <button
                            onClick={() => closeBottle(b, true)}
                            className="px-3 py-1.5 rounded-xl bg-sky-500 text-white text-xs font-bold"
                          >
                            Finita
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <>
                <p className="text-xs text-neutral-500 mb-4">
                  {activeBottles.length === 1
                    ? 'Puoi tenere fino a 2 bottiglie aperte contemporaneamente.'
                    : 'Che formato ha la bottiglia che stai aprendo?'}
                </p>
                <div className="grid grid-cols-2 gap-2.5 mb-4">
                  {BOTTLE_PRESETS.map((b) => (
                    <button
                      key={b.value}
                      onClick={() => startNewBottle(b.value)}
                      className="p-3.5 rounded-2xl border border-neutral-200 flex flex-col items-center justify-center active:bg-neutral-50 active:border-neutral-900 transition-all"
                    >
                      <span className="font-bold text-base">{b.label}</span>
                      <span className="text-[11px] text-neutral-400 mt-0.5">
                        {b.desc}
                      </span>
                    </button>
                  ))}
                </div>

                {/* Formato personalizzato */}
                <div className="flex gap-2 mb-5">
                  <input
                    type="number"
                    inputMode="numeric"
                    min={100}
                    max={5000}
                    value={customSizeInput}
                    onChange={(e) => setCustomSizeInput(e.target.value)}
                    placeholder="Personalizzato (ml, es. 600)"
                    className="flex-1 px-4 py-2.5 rounded-2xl border border-neutral-200 text-sm focus:outline-none focus:border-neutral-900"
                  />
                  <button
                    onClick={handleCustomBottleSubmit}
                    disabled={
                      !customSizeInput ||
                      Number(customSizeInput) < 100 ||
                      Number(customSizeInput) > 5000
                    }
                    className="px-4 py-2.5 rounded-2xl bg-neutral-900 text-white text-sm font-bold disabled:opacity-30"
                  >
                    Apri
                  </button>
                </div>
              </>
            )}

            <button
              onClick={() => setIsNewModalOpen(false)}
              className="w-full py-3.5 rounded-2xl bg-neutral-100 text-neutral-800 font-bold text-sm active:scale-[0.98] transition-all"
            >
              Annulla
            </button>
          </div>
        </div>
      )}

      {/* Sheet chiusura bottiglia */}
      {bottleToClose && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end justify-center backdrop-blur-sm">
          <div className="bg-white w-full max-w-md rounded-t-[2.5rem] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-2xl">
            <h3 className="text-xl font-bold">Chiudi bottiglia</h3>
            <p className="text-xs text-neutral-500 mt-1 mb-5">
              {formatBottleSize(bottleToClose.size_ml)} ·{' '}
              {sipsByBottle.get(bottleToClose.id)?.length ?? 0} sorsi registrati
            </p>
            <div className="space-y-2.5 mb-5">
              <button
                onClick={() => closeBottle(bottleToClose, true)}
                className="w-full p-4 rounded-2xl bg-sky-500 text-white font-bold text-sm flex items-center justify-between active:scale-[0.98] transition-transform"
              >
                <span className="text-left">
                  <span className="block">Finita (100%)</span>
                  <span className="text-[11px] font-medium text-sky-100">
                    Usata per calibrare il sorso medio
                  </span>
                </span>
                <Check className="w-5 h-5" />
              </button>
              <button
                onClick={() => closeBottle(bottleToClose, false)}
                className="w-full p-4 rounded-2xl border border-neutral-200 text-neutral-800 font-bold text-sm flex items-center justify-between active:bg-neutral-50 transition-colors"
              >
                <span className="text-left">
                  <span className="block">Non finita / scarta resto</span>
                  <span className="text-[11px] font-medium text-neutral-400">
                    Non altera la media del sorso
                  </span>
                </span>
                <X className="w-5 h-5 text-neutral-400" />
              </button>
            </div>
            <button
              onClick={() => setBottleToClose(null)}
              className="w-full py-3.5 rounded-2xl bg-neutral-100 text-neutral-800 font-bold text-sm"
            >
              Annulla
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
