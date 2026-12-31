import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  CalendarDays,
  CalendarRange,
  Check,
  Clock3,
  Cpu,
  Database,
  Download,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trash2,
  Wallet,
  X,
  Zap,
} from 'lucide-react'
import './App.css'

const EarningsChart = lazy(() => import('./EarningsChart'))
const DailyBarChart = lazy(() => import('./DailyBarChart'))
const MonthlyBarChart = lazy(() => import('./MonthlyBarChart'))
const YearlyBarChart = lazy(() => import('./YearlyBarChart'))

type Snapshot = {
  recordedAt: string
  cumulativeAtomic: string
  pendingAtomic: string
  paidAtomic: string
  totalHashes: string
  lastHashSeconds: number
  hashrate?: number
}

type ActiveWorker = {
  name: string
  hashrate: number
  lastShare: number
  totalHashes?: number
}

type DailyRecord = {
  dayKey: string
  earnedAtomic: string
  sampleCount: number
  gapCount: number
  finalized: boolean
}

type MonthRecord = {
  monthKey: string
  label: string
  fullMonth: string
  earned: number
  earnedAtomic: string
  daysCount: number
  sampleCount: number
  isCurrent: boolean
}

type YearRecord = {
  yearKey: string
  label: string
  earned: number
  earnedAtomic: string
  daysCount: number
  monthsCount: number
  sampleCount: number
  isCurrent: boolean
}

type FiatRates = {
  usd: number
  inr: number
}

type PaymentItem = {
  paidAt: string
  amountAtomic: string
  feeAtomic: string
  txnHash: string
  prevPaidAt: string | null
  durationMs: number | null
  earnedBetweenAtomic: string | null
  earnedSource: 'snapshots' | 'payout' | null
}

type PaymentsSummary = {
  items: PaymentItem[]
  sinceLastWithdrawal: {
    sinceAt: string
    durationMs: number
    earnedAtomic: string
    earnedSource: 'snapshots' | 'pending'
  } | null
  totalPaidAtomic: string
  totalFeesAtomic: string
}

type DashboardData = {
  settings: { address: string; timeZone: string } | null
  latest: Snapshot | null
  snapshots: Snapshot[]
  workers?: ActiveWorker[]
  totalHashrate?: number
  days: DailyRecord[]
  payments?: PaymentsSummary
  fiat?: FiatRates | null
  collector: { lastPollAt: string | null; lastError: string | null; isPolling: boolean; totalHashrate?: number }
  savedWallets?: string[]
  authProtected?: boolean
  authUnlocked?: boolean
  serverTime: string
}

type WindowChoice = 'hour' | 'day' | 'today' | 'month' | 'year' | 'custom'
type FiatPref = 'both' | 'usd' | 'inr'

const atomicScale = 1_000_000_000_000n
const defaultTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const appStartedAt = Date.now()

function formatXmr(value: string | bigint, digits = 8) {
  const amount = BigInt(value)
  const negative = amount < 0n
  const absolute = negative ? -amount : amount
  const whole = absolute / atomicScale
  const fraction = (absolute % atomicScale).toString().padStart(12, '0').slice(0, digits)
  return `${negative ? '-' : ''}${whole.toLocaleString()}.${fraction}`
}

function formatNumber(value: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value)
}

function formatHashrate(h: number) {
  if (!h || h <= 0) return '0 H/s'
  if (h >= 1_000_000) return `${(h / 1_000_000).toFixed(2)} MH/s`
  if (h >= 1_000) return `${(h / 1_000).toFixed(1)} KH/s`
  return `${h.toLocaleString()} H/s`
}

function formatFiat(
  atomic: string | bigint,
  fiat?: FiatRates | null,
  pref: FiatPref = 'both',
  perHour = false
): string | null {
  if (!fiat || (!fiat.usd && !fiat.inr)) return null
  const xmr = Number(BigInt(atomic)) / Number(atomicScale)
  if (xmr < 0) return null

  const usd = xmr * (fiat.usd || 0)
  const inr = xmr * (fiat.inr || 0)

  const formatVal = (val: number, symbol: string) => {
    if (val === 0) return `${symbol}0.00`
    if (val < 0.01) return `${symbol}${val.toFixed(4)}`
    return `${symbol}${val.toLocaleString(symbol === '₹' ? 'en-IN' : 'en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`
  }

  const suffix = perHour ? '/hr' : ''
  const usdStr = `${formatVal(usd, '$')}${suffix}`
  const inrStr = `${formatVal(inr, '₹')}${suffix}`

  if (pref === 'usd') return usdStr
  if (pref === 'inr') return inrStr
  return `${usdStr} · ${inrStr}`
}

function localDayKey(timestamp: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp))
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

function zonedMidnight(dayKey: string, timeZone: string) {
  const [year, month, day] = dayKey.split('-').map(Number)
  const target = Date.UTC(year, month - 1, day)
  let guess = target
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(guess))
    const values = Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]))
    const represented = Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second)
    guess += target - represented
  }
  return guess
}

function zonedMonthStart(dayKey: string, timeZone: string) {
  const [year, month] = dayKey.split('-').map(Number)
  const monthDayKey = `${year}-${String(month).padStart(2, '0')}-01`
  return zonedMidnight(monthDayKey, timeZone)
}

function zonedYearStart(dayKey: string, timeZone: string) {
  const [year] = dayKey.split('-').map(Number)
  return zonedMidnight(`${year}-01-01`, timeZone)
}

function localInput(timestamp: number) {
  const date = new Date(timestamp - new Date(timestamp).getTimezoneOffset() * 60_000)
  return date.toISOString().slice(0, 16)
}

function cumulativeAt(samples: Snapshot[], timestamp: number) {
  if (!samples.length) return null
  let previous = samples[0]
  if (timestamp <= Date.parse(previous.recordedAt)) return BigInt(previous.cumulativeAtomic)
  for (let index = 1; index < samples.length; index += 1) {
    const current = samples[index]
    const previousTime = Date.parse(previous.recordedAt)
    const currentTime = Date.parse(current.recordedAt)
    if (timestamp <= currentTime) {
      const duration = BigInt(Math.max(1, currentTime - previousTime))
      const elapsed = BigInt(Math.max(0, timestamp - previousTime))
      const difference = BigInt(current.cumulativeAtomic) - BigInt(previous.cumulativeAtomic)
      if (difference <= 0n) return BigInt(previous.cumulativeAtomic)
      return BigInt(previous.cumulativeAtomic) + difference * elapsed / duration
    }
    previous = current
  }
  return BigInt(previous.cumulativeAtomic)
}

function intervalAmount(samples: Snapshot[], from: number, to: number) {
  const start = cumulativeAt(samples, from)
  const end = cumulativeAt(samples, to)
  return start === null || end === null || end < start ? 0n : end - start
}

async function requestJson<T>(url: string, options: RequestInit = {}, accessKey = ''): Promise<T> {
  const adminKey = localStorage.getItem('orelog_admin_key') || ''
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(accessKey ? { 'X-Dashboard-Key': accessKey } : {}),
      ...(adminKey ? { 'X-Orelog-Key': adminKey } : {}),
      ...options.headers,
    },
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const err = new Error(body?.error || (response.status === 401 ? 'Enter the admin password to continue.' : `Request failed (${response.status})`)) as Error & { status?: number }
    err.status = response.status
    throw err
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

function App() {
  const [data, setData] = useState<DashboardData | null>(null)
  const [choice, setChoice] = useState<WindowChoice>('day')
  const [customFrom, setCustomFrom] = useState(() => localInput(appStartedAt - 60 * 60 * 1000))
  const [customTo, setCustomTo] = useState(() => localInput(appStartedAt))
  const [fiatPref, setFiatPref] = useState<FiatPref>(() => (localStorage.getItem('orelog_fiat_pref') as FiatPref) || 'both')
  const [historyView, setHistoryView] = useState<'daily' | 'monthly' | 'yearly'>('daily')
  const [selectedMonth, setSelectedMonth] = useState<string>('all')
  const [selectedYear, setSelectedYear] = useState<string>('all')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [walletModalOpen, setWalletModalOpen] = useState(false)
  const [newWalletInput, setNewWalletInput] = useState('')
  const [addressInput, setAddressInput] = useState('')
  const [timeZoneInput, setTimeZoneInput] = useState(defaultTimeZone)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [clock, setClock] = useState(appStartedAt)
  const [dialogTab, setDialogTab] = useState<'settings' | 'data' | 'audit'>('settings')
  const [auditLogs, setAuditLogs] = useState<Array<{ at: string; method: string; path: string; status: number; ip: string; ua: string; detail: Record<string, unknown> }>>([])
  const [auditLoading, setAuditLoading] = useState(false)
  const [exportScope, setExportScope] = useState<'all' | 'today' | 'date'>('today')
  const [exportDateInput, setExportDateInput] = useState(() => new Date().toISOString().slice(0, 10))
  const [deleteScope, setDeleteScope] = useState<'today' | 'date' | 'all'>('today')
  const [deleteDateInput, setDeleteDateInput] = useState(() => new Date().toISOString().slice(0, 10))
  const [deleting, setDeleting] = useState(false)
  const [adminToken, setAdminToken] = useState(() => localStorage.getItem('orelog_admin_key') || '')
  const [unlockModalOpen, setUnlockModalOpen] = useState(false)
  const [passwordInput, setPasswordInput] = useState('')
  const [unlocking, setUnlocking] = useState(false)
  const [unlockError, setUnlockError] = useState('')

  const handleUnlock = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setUnlocking(true)
    setUnlockError('')
    try {
      const res = await requestJson<{ ok: boolean; token: string }>('/api/auth/unlock', {
        method: 'POST',
        body: JSON.stringify({ password: passwordInput }),
      })
      if (res.token) {
        localStorage.setItem('orelog_admin_key', res.token)
        setAdminToken(res.token)
      }
      setPasswordInput('')
      setUnlockModalOpen(false)
      setNotice('Admin access unlocked for this browser (7 days).')
      await refresh()
      window.setTimeout(() => setNotice(''), 6000)
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : 'Invalid admin password.')
    } finally {
      setUnlocking(false)
    }
  }

  const handleLock = async () => {
    await requestJson('/api/auth/logout', { method: 'POST' }).catch(() => {})
    localStorage.removeItem('orelog_admin_key')
    setAdminToken('')
    setNotice('Admin access locked.')
    await refresh()
    window.setTimeout(() => setNotice(''), 4000)
  }

  const loadAuditLogs = async () => {
    setAuditLoading(true)
    try {
      const res = await requestJson<{ items: typeof auditLogs }>('/api/audit')
      setAuditLogs(res.items || [])
    } catch (err: any) {
      if (err?.status === 401) {
        setUnlockModalOpen(true)
      }
    } finally {
      setAuditLoading(false)
    }
  }

  const cycleFiatPref = () => {
    setFiatPref((current) => {
      const next = current === 'both' ? 'usd' : current === 'usd' ? 'inr' : 'both'
      localStorage.setItem('orelog_fiat_pref', next)
      return next
    })
  }

  const handleExport = (scope: 'all' | 'today' | 'date', date?: string) => {
    if (data?.authProtected && !data?.authUnlocked && !adminToken) {
      setUnlockModalOpen(true)
      return
    }
    const params = new URLSearchParams({ scope })
    if (scope === 'date' && date) params.set('date', date)
    if (adminToken) params.set('key', adminToken)
    window.open(`/api/export?${params.toString()}`, '_blank')
  }

  const handleDelete = async (scope: 'all' | 'today' | 'date', date?: string) => {
    if (data?.authProtected && !data?.authUnlocked && !adminToken) {
      setUnlockModalOpen(true)
      return
    }
    const label = scope === 'all' ? 'ALL historical earnings data' : scope === 'today' ? "today's collected data" : `data for ${date}`
    let confirmText: string | undefined
    if (scope === 'all') {
      const typed = window.prompt('WARNING: This wipes ALL history for this wallet.\nType DELETE ALL to confirm:')
      if (typed !== 'DELETE ALL') return
      confirmText = 'DELETE ALL'
    } else if (!window.confirm(`Are you sure you want to permanently delete ${label}?`)) {
      return
    }
    setDeleting(true)
    setError('')
    try {
      await requestJson('/api/data', {
        method: 'DELETE',
        headers: { 'X-Orelog-Confirm': '1' },
        body: JSON.stringify({ scope, date, confirmText }),
      })
      setNotice(`Deleted ${label} successfully.`)
      await refresh()
      window.setTimeout(() => setNotice(''), 6000)
    } catch (err: any) {
      if (err?.status === 401) {
        localStorage.removeItem('orelog_admin_key')
        setAdminToken('')
        setUnlockModalOpen(true)
      }
      setError(err instanceof Error ? err.message : 'Failed to delete data.')
    } finally {
      setDeleting(false)
    }
  }

  const refresh = useCallback(async (startAt?: number, endAt?: number) => {
    try {
      const params = new URLSearchParams()
      if (startAt) params.set('from', String(startAt))
      if (endAt) params.set('to', String(endAt))
      const result = await requestJson<DashboardData>(`/api/data?${params}`)
      setData(result)
      setAddressInput((current) => current || result.settings?.address || '')
      setTimeZoneInput(result.settings?.timeZone || defaultTimeZone)
      setError(result.collector.lastError || '')
    } catch (requestError) {
      const message = requestError instanceof Error ? requestError.message : 'Unable to load dashboard data.'
      setError(message)
    } finally {
      setLoading(false)
    }
  }, [])

  const refreshLatestPeriod = useEffectEvent(() => {
    void refresh()
  })

  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    const initial = window.setTimeout(refreshLatestPeriod, 0)
    const timer = window.setInterval(refreshLatestPeriod, 60_000)
    return () => {
      window.clearTimeout(initial)
      window.clearInterval(timer)
    }
  }, [])

  // Trigger server-side poll
  useEffect(() => {
    const poll = () => fetch('/api/poll').catch(() => {})
    poll()
    const timer = window.setInterval(poll, 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const timeZone = data?.settings?.timeZone || timeZoneInput || defaultTimeZone
  const latestAt = data?.latest ? Date.parse(data.latest.recordedAt) : 0
  const latestAge = latestAt ? Math.max(0, Math.floor((clock - latestAt) / 1000)) : null
  const minerAge = data?.latest?.lastHashSeconds
    ? Math.max(0, Math.floor(clock / 1000) - data.latest.lastHashSeconds)
    : null
  const minerOnline = minerAge !== null && minerAge < 10 * 60

  const windowRange = useMemo(() => {
    const end = latestAt || clock
    if (choice === 'hour') return { from: end - 60 * 60 * 1000, to: end }
    if (choice === 'today') return { from: zonedMidnight(localDayKey(end, timeZone), timeZone), to: end }
    if (choice === 'month') return { from: zonedMonthStart(localDayKey(end, timeZone), timeZone), to: end }
    if (choice === 'year') return { from: zonedYearStart(localDayKey(end, timeZone), timeZone), to: end }
    if (choice === 'custom') {
      const from = Date.parse(customFrom) || end - 60 * 60 * 1000
      const to = Math.min(Date.parse(customTo) || end, end)
      return { from: Math.min(from, to), to: Math.max(from, to) }
    }
    return { from: end - 24 * 60 * 60 * 1000, to: end }
  }, [choice, customFrom, customTo, latestAt, clock, timeZone])

  const refreshSelectedRange = useEffectEvent(() => {
    if (data?.latest) void refresh(windowRange.from, windowRange.to)
  })

  useEffect(() => {
    const timer = window.setTimeout(refreshSelectedRange, 0)
    return () => window.clearTimeout(timer)
  }, [choice, customFrom, customTo, data?.latest?.recordedAt])

  const intervalEarned = useMemo(
    () => intervalAmount(data?.snapshots || [], windowRange.from, windowRange.to),
    [data?.snapshots, windowRange.from, windowRange.to]
  )
  const oneHourEarned = data?.latest && data.snapshots.length
    ? intervalAmount(data.snapshots, latestAt - 60 * 60 * 1000, latestAt)
    : 0n
  const dayKey = localDayKey(latestAt || clock, timeZone)
  const todayRecord = data?.days.find((day) => day.dayKey === dayKey)
  const todayEarned = BigInt(todayRecord?.earnedAtomic || '0')
  
  const currentMonthKey = dayKey.slice(0, 7) // "YYYY-MM"
  const currentMonthName = useMemo(() => {
    const [year, month] = currentMonthKey.split('-').map(Number)
    return new Date(Date.UTC(year, month - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase()
  }, [currentMonthKey])

  const thisMonthEarned = useMemo(() => {
    if (!data?.days?.length) return 0n
    return data.days
      .filter((day) => day.dayKey.startsWith(currentMonthKey))
      .reduce((acc, day) => acc + BigInt(day.earnedAtomic || '0'), 0n)
  }, [data?.days, currentMonthKey])

  const currentYearKey = dayKey.slice(0, 4) // "YYYY"
  const thisYearEarned = useMemo(() => {
    if (!data?.days?.length) return 0n
    return data.days
      .filter((day) => day.dayKey.startsWith(currentYearKey))
      .reduce((acc, day) => acc + BigInt(day.earnedAtomic || '0'), 0n)
  }, [data?.days, currentYearKey])

  const monthlyRecords = useMemo<MonthRecord[]>(() => {
    if (!data?.days?.length) return []
    const map = new Map<string, { earnedAtomic: bigint; sampleCount: number; daysCount: number }>()

    for (const day of data.days) {
      const mKey = day.dayKey.slice(0, 7)
      const existing = map.get(mKey) || { earnedAtomic: 0n, sampleCount: 0, daysCount: 0 }
      existing.earnedAtomic += BigInt(day.earnedAtomic || '0')
      existing.sampleCount += day.sampleCount || 0
      existing.daysCount += 1
      map.set(mKey, existing)
    }

    const result: MonthRecord[] = []
    for (const [mKey, val] of map.entries()) {
      const [year, month] = mKey.split('-').map(Number)
      const date = new Date(Date.UTC(year, month - 1, 1))
      const label = date.toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' })
      const fullMonth = date.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
      result.push({
        monthKey: mKey,
        label,
        fullMonth,
        earnedAtomic: val.earnedAtomic.toString(),
        earned: Number(val.earnedAtomic) / Number(atomicScale),
        daysCount: val.daysCount,
        sampleCount: val.sampleCount,
        isCurrent: mKey === currentMonthKey,
      })
    }

    return result.sort((a, b) => b.monthKey.localeCompare(a.monthKey))
  }, [data?.days, currentMonthKey])

  const yearlyRecords = useMemo<YearRecord[]>(() => {
    if (!data?.days?.length) return []
    const map = new Map<string, { earnedAtomic: bigint; sampleCount: number; daysCount: number; months: Set<string> }>()

    for (const day of data.days) {
      const yKey = day.dayKey.slice(0, 4)
      const mKey = day.dayKey.slice(0, 7)
      const existing = map.get(yKey) || { earnedAtomic: 0n, sampleCount: 0, daysCount: 0, months: new Set<string>() }
      existing.earnedAtomic += BigInt(day.earnedAtomic || '0')
      existing.sampleCount += day.sampleCount || 0
      existing.daysCount += 1
      existing.months.add(mKey)
      map.set(yKey, existing)
    }

    const result: YearRecord[] = []
    for (const [yKey, val] of map.entries()) {
      result.push({
        yearKey: yKey,
        label: yKey,
        earnedAtomic: val.earnedAtomic.toString(),
        earned: Number(val.earnedAtomic) / Number(atomicScale),
        daysCount: val.daysCount,
        monthsCount: val.months.size,
        sampleCount: val.sampleCount,
        isCurrent: yKey === currentYearKey,
      })
    }

    return result.sort((a, b) => b.yearKey.localeCompare(a.yearKey))
  }, [data?.days, currentYearKey])

  const filteredMonthlyRecords = useMemo(() => {
    if (selectedYear === 'all') return monthlyRecords
    return monthlyRecords.filter((m) => m.monthKey.startsWith(selectedYear))
  }, [monthlyRecords, selectedYear])

  const filteredDays = useMemo(() => {
    if (!data?.days?.length) return []
    return data.days.filter((d) => {
      if (selectedMonth !== 'all') return d.dayKey.startsWith(selectedMonth)
      if (selectedYear !== 'all') return d.dayKey.startsWith(selectedYear)
      return true
    })
  }, [data?.days, selectedMonth, selectedYear])

  const hourlyRate = windowRange.to > windowRange.from
    ? Number(intervalEarned) / Number(atomicScale) / ((windowRange.to - windowRange.from) / 3_600_000)
    : 0
  const hourlyRateAtomic = BigInt(Math.max(0, Math.round(hourlyRate * Number(atomicScale))))

  const activeWorkers = useMemo(() => data?.workers || [], [data?.workers])
  const onlineWorkersCount = useMemo(() => {
    return activeWorkers.filter((worker) => {
      const workerAge = worker.lastShare > 0 ? Math.max(0, Math.floor(clock / 1000) - worker.lastShare) : null
      return (workerAge !== null && workerAge < 600) || worker.hashrate > 0
    }).length
  }, [activeWorkers, clock])

  const totalCombinedHashrate = useMemo(() => {
    const sumWorkers = activeWorkers.reduce((acc, worker) => {
      const workerAge = worker.lastShare > 0 ? Math.max(0, Math.floor(clock / 1000) - worker.lastShare) : null
      const isOnline = (workerAge !== null && workerAge < 600) || worker.hashrate > 0
      return acc + (isOnline ? (worker.hashrate || 0) : 0)
    }, 0)
    const poolGlobal = Number(data?.totalHashrate ?? data?.collector?.totalHashrate ?? data?.latest?.hashrate ?? 0)
    return Math.max(sumWorkers, poolGlobal)
  }, [activeWorkers, clock, data?.totalHashrate, data?.collector?.totalHashrate, data?.latest?.hashrate])

  const chartData = useMemo(() => {
    const samples = data?.snapshots || []
    const baseCombined = cumulativeAt(samples, windowRange.from)
    if (baseCombined === null) return []
    
    const points: Array<{ at: number; earned: number }> = [
      { at: windowRange.from, earned: 0 }
    ]

    for (const sample of samples) {
      const timestamp = Date.parse(sample.recordedAt)
      if (timestamp < windowRange.from || timestamp > windowRange.to) continue
      
      const valCombined = BigInt(sample.cumulativeAtomic) - baseCombined
      points.push({ 
        at: timestamp, 
        earned: Number(valCombined > 0n ? valCombined : 0n) / Number(atomicScale) 
      })
    }
    
    if (points.length === 1 && data?.latest) {
      const valCombined = intervalAmount(samples, windowRange.from, windowRange.to)
      points.push({ 
        at: windowRange.to, 
        earned: Number(valCombined) / Number(atomicScale) 
      })
    }
    return points
  }, [data?.snapshots, data?.latest, windowRange.from, windowRange.to])

  const saveSettings = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      const response = await requestJson<{ reset: boolean; isSwitch?: boolean }>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ address: addressInput, timeZone: timeZoneInput }),
      })
      setSettingsOpen(false)
      const noticeMsg = response.isSwitch
        ? (response.reset ? 'Switched to new wallet profile. Starting fresh earnings log.' : 'Switched wallet profile. Loaded all preserved historical records.')
        : 'Miner settings updated.'
      setNotice(noticeMsg)
      await refresh()
      window.setTimeout(() => setNotice(''), 7000)
    } catch (requestError: any) {
      if (requestError?.status === 401) {
        localStorage.removeItem('orelog_admin_key')
        setAdminToken('')
        setUnlockModalOpen(true)
      }
      setError(requestError instanceof Error ? requestError.message : 'Unable to save settings.')
    } finally {
      setSaving(false)
    }
  }

  const switchWalletDirectly = async (walletAddress: string) => {
    if (walletAddress === data?.settings?.address) return
    setSaving(true)
    setError('')
    try {
      const response = await requestJson<{ reset: boolean; isSwitch?: boolean }>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ address: walletAddress, timeZone: timeZoneInput || data?.settings?.timeZone || defaultTimeZone }),
      })
      setAddressInput(walletAddress)
      setSettingsOpen(false)
      const noticeMsg = response.isSwitch
        ? (response.reset ? 'Switched to new wallet profile. Starting fresh earnings log.' : 'Switched wallet profile. Loaded all preserved historical records.')
        : 'Miner settings updated.'
      setNotice(noticeMsg)
      await refresh()
      window.setTimeout(() => setNotice(''), 7000)
    } catch (requestError: any) {
      if (requestError?.status === 401) {
        localStorage.removeItem('orelog_admin_key')
        setAdminToken('')
        setUnlockModalOpen(true)
      }
      setError(requestError instanceof Error ? requestError.message : 'Unable to switch wallet.')
    } finally {
      setSaving(false)
    }
  }

  const chooseWindow = (next: WindowChoice) => {
    setChoice(next)
    if (next === 'custom') {
      setCustomTo(localInput(latestAt || Date.now()))
      setCustomFrom(localInput((latestAt || Date.now()) - 60 * 60 * 1000))
    }
  }

  const activePeriodName =
    choice === 'hour'
      ? 'Last hour'
      : choice === 'day'
      ? 'Last 24 hours'
      : choice === 'today'
      ? 'Today'
      : choice === 'month'
      ? `This month (${currentMonthName})`
      : choice === 'year'
      ? `This year (${currentYearKey})`
      : 'Selected interval'

  const formattedLatest = data?.latest
    ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date(data.latest.recordedAt))
    : 'Waiting for first snapshot'
  const refreshWindow = () => {
    setLoading(true)
    void refresh(windowRange.from, windowRange.to)
  }

  if (!loading && !data?.settings) {
    return (
      <main className="setup-screen">
        <header className="topbar setup-topbar">
          <Brand />
          <span className="topbar-note"><ShieldCheck size={15} /> Read-only pool connection</span>
        </header>
        <section className="setup-content">
          <div className="setup-index">01 / CONNECT</div>
          <h1>Start your<br /><span>earnings log.</span></h1>
          <p className="setup-copy">Connect a miner address to begin measuring credited XMR. Collection starts with the first pool snapshot; prior earnings are not included in interval totals.</p>
          <form className="setup-form" onSubmit={saveSettings}>
            {data?.savedWallets && data.savedWallets.length > 0 && (
              <div className="saved-wallets-picker setup-wallets-picker">
                <span className="saved-wallets-title">SAVED WALLETS (CLICK TO SELECT):</span>
                <div className="saved-wallets-chips">
                  {data.savedWallets.map((w) => (
                    <button
                      key={w}
                      type="button"
                      className={`saved-wallet-chip ${w === addressInput ? 'selected' : ''}`}
                      onClick={() => setAddressInput(w)}
                      title={`Select ${w}`}
                    >
                      ★ {w.slice(0, 8)}…{w.slice(-6)} (Use this address)
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className="field-label" htmlFor="setup-address">Monero wallet address</label>
            <input id="setup-address" autoComplete="off" spellCheck={false} value={addressInput} onChange={(event) => setAddressInput(event.target.value)} placeholder="4... or 8..." required />
            <label className="field-label" htmlFor="setup-timezone">Daily log timezone</label>
            <input id="setup-timezone" value={timeZoneInput} onChange={(event) => setTimeZoneInput(event.target.value)} placeholder="Europe/London" required />
            <div className="setup-footnote"><Clock3 size={15} /> Days close at midnight in this timezone.</div>
            {error && <p className="form-error">{error}</p>}
            <button className="button button-primary" type="submit" disabled={saving}>{saving ? <RefreshCw className="spin" size={16} /> : <Activity size={16} />} {saving ? 'Connecting…' : 'Connect miner'}</button>
          </form>
        </section>
        <footer className="setup-footer"><span>SUPPORTXMR · XMR TRACKER</span><span>COLLECTION INTERVAL 60 SEC</span></footer>
      </main>
    )
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <Brand />
        <div className="pool-label"><span className="pool-pip" /> SUPPORTXMR <span className="topbar-divider">/</span> MONERO</div>
        
        {data?.fiat?.usd ? (
          <button
            type="button"
            className="fiat-ticker-pill"
            onClick={cycleFiatPref}
            title={`Click to switch currency format (USD / INR / Both)`}
          >
            <span className="fiat-ticker-dot" />
            <span>1 XMR ≈ {fiatPref === 'inr' ? `₹${data.fiat.inr.toLocaleString('en-IN')}` : fiatPref === 'usd' ? `$${data.fiat.usd.toFixed(2)}` : `$${data.fiat.usd.toFixed(2)} · ₹${data.fiat.inr.toLocaleString('en-IN')}`}</span>
          </button>
        ) : null}

        <div className="topbar-actions">
          {data?.authProtected && (
            <button
              type="button"
              className="wallet-topbar-pill"
              onClick={() => (data.authUnlocked ? void handleLock() : setUnlockModalOpen(true))}
              title={data.authUnlocked ? 'Admin unlocked (click to lock)' : 'Admin locked (click to unlock)'}
            >
              <ShieldCheck size={13} />
              <span>{data.authUnlocked ? 'UNLOCKED' : 'LOCKED'}</span>
            </button>
          )}
          <button
            type="button"
            className="wallet-topbar-pill"
            onClick={() => setWalletModalOpen(true)}
            title="Switch or manage Monero wallets"
          >
            <Wallet size={13} />
            <span>{data?.settings?.address ? `${data.settings.address.slice(0, 6)}…${data.settings.address.slice(-4)}` : 'Wallet'}</span>
            <span className="wallet-pill-badge">{data?.savedWallets?.length || 1}</span>
          </button>
          <div className={`connection-state ${data?.collector.lastError ? 'connection-error' : ''}`}>
            <span className="live-pip" />
            {data?.collector.lastError ? 'API ISSUE' : loading ? 'SYNCING' : 'COLLECTING'}
          </div>
          <button className="icon-button" aria-label="Dashboard settings" title="Dashboard settings" onClick={() => setSettingsOpen(true)}><Settings2 size={18} /></button>
          <button className="icon-button" aria-label="Refresh data" title="Refresh data" onClick={refreshWindow}><RefreshCw size={16} className={loading ? 'spin' : ''} /></button>
        </div>
      </header>

      <main className="dashboard-main">
        <section className="page-heading">
          <div>
            <div className="eyebrow-row">
              <p className="eyebrow">MINER PERFORMANCE <span>·</span> {data?.settings?.address.slice(0, 8)}…{data?.settings?.address.slice(-6)}</p>
              <button
                type="button"
                className="wallet-switch-trigger-btn"
                onClick={() => setWalletModalOpen(true)}
                title="Switch active wallet or connect another address"
              >
                <Wallet size={12} /> Switch Wallet
              </button>
            </div>
            <h1>Earnings <span>monitor</span></h1>
          </div>
          <div className="activity-badge">
            <span className={`activity-pip ${minerOnline ? '' : 'activity-idle'}`} />
            <div>
              <strong>{minerOnline ? `Mining @ ${formatHashrate(totalCombinedHashrate)}` : 'No recent shares'}</strong>
              <small>{minerAge === null ? 'Waiting for first share' : `Last share ${formatAge(minerAge)} ago`}</small>
            </div>
          </div>
        </section>

        {notice && <div className="notice"><Check size={16} /> {notice}<button aria-label="Dismiss notice" onClick={() => setNotice('')}><X size={15} /></button></div>}
        {error && <div className="error-banner"><AlertTriangle size={16} /><span>{error}</span></div>}

        <section className="earnings-layout">
          <div className="earnings-focus">
            <div className="focus-topline">
              <span><Activity size={15} /> CREDITS IN INTERVAL</span>
              <span className="asof">AS OF {formattedLatest}</span>
            </div>
            <div className="focus-value">
              <span>{formatXmr(intervalEarned)}</span>
              <em>XMR</em>
            </div>
            {data?.fiat && (
              <div className="focus-fiat">
                ≈ {formatFiat(intervalEarned, data.fiat, fiatPref) || '—'}
              </div>
            )}
            <div className="focus-bottomline">
              <div className="rate-readout">
                <ArrowUpRight size={16} />
                <strong>{formatXmr(hourlyRateAtomic)}</strong>
                <span>XMR / HR</span>
                {data?.fiat && hourlyRate > 0 && (
                  <span className="rate-fiat">
                    (≈ {formatFiat(hourlyRateAtomic, data.fiat, fiatPref, true)})
                  </span>
                )}
              </div>
              <div className="window-controls" role="group" aria-label="Earnings interval">
                <button className={choice === 'hour' ? 'selected' : ''} onClick={() => chooseWindow('hour')}>1H</button>
                <button className={choice === 'day' ? 'selected' : ''} onClick={() => chooseWindow('day')}>24H</button>
                <button className={choice === 'today' ? 'selected' : ''} onClick={() => chooseWindow('today')}>TODAY</button>
                <button className={choice === 'month' ? 'selected' : ''} onClick={() => chooseWindow('month')}>MONTH</button>
                <button className={choice === 'year' ? 'selected' : ''} onClick={() => chooseWindow('year')}>YEAR</button>
                <button className={choice === 'custom' ? 'selected' : ''} onClick={() => chooseWindow('custom')}><CalendarDays size={14} /><span>CUSTOM</span></button>
              </div>
            </div>
            {choice === 'custom' && <div className="custom-range">
              <label>FROM <input aria-label="Interval start" type="datetime-local" value={customFrom} onChange={(event) => setCustomFrom(event.target.value)} /></label>
              <ArrowDownRight size={14} />
              <label>TO <input aria-label="Interval end" type="datetime-local" value={customTo} onChange={(event) => setCustomTo(event.target.value)} /></label>
              <span>Device local time</span>
            </div>}
          </div>

          <div className="metric-stack">
            <Metric
              label="TODAY · MIDNIGHT RESET"
              value={formatXmr(todayEarned)}
              fiatValue={formatFiat(todayEarned, data?.fiat, fiatPref)}
              unit="XMR"
              icon={<CalendarDays size={16} />}
              accent="orange"
            />
            <Metric
              label={`THIS MONTH · ${currentMonthName}`}
              value={formatXmr(thisMonthEarned)}
              fiatValue={formatFiat(thisMonthEarned, data?.fiat, fiatPref)}
              unit="XMR"
              icon={<CalendarRange size={16} />}
              accent="purple"
            />
            <Metric
              label={`THIS YEAR · ${currentYearKey}`}
              value={formatXmr(thisYearEarned)}
              fiatValue={formatFiat(thisYearEarned, data?.fiat, fiatPref)}
              unit="XMR"
              icon={<CalendarDays size={16} />}
              accent="mint"
            />
            <Metric
              label="PENDING BALANCE"
              value={formatXmr(data?.latest?.pendingAtomic || '0')}
              fiatValue={formatFiat(data?.latest?.pendingAtomic || '0', data?.fiat, fiatPref)}
              unit="XMR"
              icon={<Wallet size={16} />}
              accent="mint"
            />
            <Metric
              label="LAST HOUR"
              value={formatXmr(oneHourEarned)}
              fiatValue={formatFiat(oneHourEarned, data?.fiat, fiatPref)}
              unit="XMR"
              icon={<Zap size={16} />}
              accent="blue"
            />
          </div>
        </section>

        {/* Active Workers Section */}
        <section className="worker-panel">
          <div className="section-heading lower-heading">
            <div>
              <p className="eyebrow">SUPPORTXMR POOL</p>
              <h2>Active miners</h2>
            </div>
            <div className="worker-header-tags">
              <span className={`total-hashrate-pill ${totalCombinedHashrate > 0 ? 'online' : 'idle'}`}>
                <Zap size={11} />
                <span className="pill-label">TOTAL HASHRATE</span>
                <strong>{formatHashrate(totalCombinedHashrate)}</strong>
              </span>
              <span className="timezone-tag">
                {onlineWorkersCount > 0 ? `${onlineWorkersCount} MINING NOW` : 'NO ACTIVE WORKERS'}
              </span>
            </div>
          </div>
          <div className="worker-grid">
            {activeWorkers.map((worker) => {
              const workerAge = worker.lastShare > 0 ? Math.max(0, Math.floor(clock / 1000) - worker.lastShare) : null
              const isOnline = (workerAge !== null && workerAge < 600) || worker.hashrate > 0
              const currentHashrate = isOnline ? worker.hashrate : 0
              return (
                <article className="worker-card" key={worker.name}>
                  <div className="worker-card-header">
                    <span className="worker-name">
                      <Cpu size={14} />
                      {worker.name}
                    </span>
                    <span className={`worker-status-badge ${isOnline ? 'worker-status-online' : 'worker-status-idle'}`}>
                      <span className="worker-status-pip" />
                      {isOnline ? 'MINING' : 'IDLE'}
                    </span>
                  </div>
                  <div className="worker-stats">
                    <div className="worker-hashrate">
                      {formatHashrate(currentHashrate)}
                    </div>
                    <div className="worker-last-share">
                      {workerAge === null ? 'No shares yet' : `Last share ${formatAge(workerAge)} ago`}
                    </div>
                  </div>
                </article>
              )
            })}
            {!activeWorkers.length && (
              <p className="worker-empty">
                <Cpu size={14} style={{ display: 'inline', verticalAlign: 'middle', marginRight: '6px' }} />
                {data?.latest ? 'No separate worker IDs reported. Mining under default account.' : 'Waiting for worker activity from SupportXMR.'}
              </p>
            )}
          </div>
        </section>

        <section className="chart-section">
          <div className="section-heading">
            <div><p className="eyebrow">CUMULATIVE POOL CREDIT</p><h2>{activePeriodName}</h2></div>
            <div className="chart-legend"><span /> EARNED XMR</div>
          </div>
          <div className="chart-wrap">
            {chartData.length > 1 ? <Suspense fallback={<div className="chart-empty">Loading chart…</div>}>
              <EarningsChart data={chartData} from={windowRange.from} to={windowRange.to} />
            </Suspense> : <div className="chart-empty"><Activity size={19} /><span>{data?.latest ? 'More snapshots will shape this chart.' : 'Waiting for the first pool snapshot.'}</span></div>}
          </div>
          <div className="chart-foot"><span>INTERVAL START <strong>{new Date(windowRange.from).toLocaleString()}</strong></span><span>ESTIMATED RATE <strong>{formatXmr(hourlyRateAtomic)} XMR / HR</strong></span><span>COLLECTION EVERY 60 SEC</span></div>
        </section>

        <section className="lower-grid">
          <div className="daily-panel">
            <div className="section-heading lower-heading">
              <div>
                <p className="eyebrow">HISTORICAL LEDGER <span>·</span> {timeZone}</p>
                <h2>{historyView === 'daily' ? 'Daily earnings' : historyView === 'monthly' ? 'Monthly earnings' : 'Yearly earnings'}</h2>
              </div>
              <div className="ledger-heading-actions">
                {historyView !== 'yearly' && yearlyRecords.length > 0 && (
                  <div className="month-select-wrap">
                    <CalendarDays size={13} />
                    <select
                      value={selectedYear}
                      onChange={(e) => {
                        setSelectedYear(e.target.value)
                        setSelectedMonth('all')
                      }}
                      className="month-dropdown"
                      aria-label="Filter ledger year"
                    >
                      <option value="all">ALL YEARS ({yearlyRecords.length}Y)</option>
                      {yearlyRecords.map((y) => (
                        <option key={y.yearKey} value={y.yearKey}>
                          {y.yearKey} ({y.daysCount}D)
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {historyView === 'daily' && filteredMonthlyRecords.length > 0 && (
                  <div className="month-select-wrap">
                    <CalendarRange size={13} />
                    <select
                      value={selectedMonth}
                      onChange={(e) => setSelectedMonth(e.target.value)}
                      className="month-dropdown"
                      aria-label="Filter ledger month"
                    >
                      <option value="all">ALL MONTHS ({filteredDays.length}D)</option>
                      {filteredMonthlyRecords.map((m) => (
                        <option key={m.monthKey} value={m.monthKey}>
                          {m.fullMonth.toUpperCase()} ({m.daysCount}D)
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="view-toggle-group" role="tablist" aria-label="Ledger view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyView === 'daily'}
                    className={`view-toggle-btn ${historyView === 'daily' ? 'active' : ''}`}
                    onClick={() => setHistoryView('daily')}
                  >
                    Daily
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyView === 'monthly'}
                    className={`view-toggle-btn ${historyView === 'monthly' ? 'active' : ''}`}
                    onClick={() => setHistoryView('monthly')}
                  >
                    Monthly
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyView === 'yearly'}
                    className={`view-toggle-btn ${historyView === 'yearly' ? 'active' : ''}`}
                    onClick={() => setHistoryView('yearly')}
                  >
                    Yearly
                  </button>
                </div>
              </div>
            </div>

            {historyView === 'daily' ? (
              <>
                {filteredDays.length > 0 && (
                  <Suspense fallback={null}>
                    <DailyBarChart days={filteredDays} fiat={data?.fiat} fiatPref={fiatPref} />
                  </Suspense>
                )}
                <div className="daily-table-wrap">
                  <table className="daily-table">
                    <thead><tr><th>DAY</th><th>EARNED</th><th>STATUS</th><th>ACTIONS</th></tr></thead>
                    <tbody>{filteredDays.map((day) => <tr key={day.dayKey}>
                      <td><span className="day-date">{day.dayKey}</span><small>{day.sampleCount.toLocaleString()} samples</small></td>
                      <td className="daily-amount">
                        <div>{formatXmr(day.earnedAtomic)} <small>XMR</small></div>
                        {data?.fiat && (
                          <small className="daily-fiat-sub">
                            ≈ {formatFiat(day.earnedAtomic, data.fiat, fiatPref)}
                          </small>
                        )}
                      </td>
                      <td><span className={`record-status ${day.finalized ? 'finalized' : 'recording'}`}><span />{day.finalized ? 'FINAL' : 'RECORDING'}</span></td>
                      <td>
                        <div className="table-actions">
                          <button className="icon-action-button" title={`Export JSON for ${day.dayKey}`} onClick={() => handleExport('date', day.dayKey)}><Download size={13} /></button>
                          <button className="icon-action-button action-danger" title={`Delete data for ${day.dayKey}`} onClick={() => handleDelete('date', day.dayKey)}><Trash2 size={13} /></button>
                        </div>
                      </td>
                    </tr>)}</tbody>
                  </table>
                  {!filteredDays.length && (
                    <div className="table-empty">
                      {selectedMonth !== 'all' ? `No daily records found for ${selectedMonth}.` : selectedYear !== 'all' ? `No daily records found for ${selectedYear}.` : 'The daily log begins with your first pool snapshot.'}
                    </div>
                  )}
                </div>
                <p className="table-note"><ShieldCheck size={14} /> Daily totals are based on pool balance changes recorded during active monitoring.</p>
              </>
            ) : historyView === 'monthly' ? (
              <>
                {filteredMonthlyRecords.length > 0 && (
                  <Suspense fallback={null}>
                    <MonthlyBarChart months={filteredMonthlyRecords} fiat={data?.fiat} fiatPref={fiatPref} />
                  </Suspense>
                )}
                <div className="daily-table-wrap">
                  <table className="daily-table">
                    <thead><tr><th>MONTH</th><th>TOTAL EARNED</th><th>DAILY AVG</th><th>DAYS MONITORED</th><th>ACTIONS</th></tr></thead>
                    <tbody>{filteredMonthlyRecords.map((m) => {
                      const avgDailyAtomic = m.daysCount > 0 ? (BigInt(m.earnedAtomic) / BigInt(m.daysCount)).toString() : '0'
                      return (
                        <tr key={m.monthKey}>
                          <td>
                            <span className="day-date">{m.fullMonth}</span>
                            <small>{m.sampleCount.toLocaleString()} samples</small>
                          </td>
                          <td className="daily-amount">
                            <div>{formatXmr(m.earnedAtomic)} <small>XMR</small></div>
                            {data?.fiat && (
                              <small className="daily-fiat-sub">
                                ≈ {formatFiat(m.earnedAtomic, data.fiat, fiatPref)}
                              </small>
                            )}
                          </td>
                          <td className="daily-amount">
                            <div>{formatXmr(avgDailyAtomic, 6)} <small>XMR/day</small></div>
                            {data?.fiat && (
                              <small className="daily-fiat-sub">
                                ≈ {formatFiat(avgDailyAtomic, data.fiat, fiatPref)}/day
                              </small>
                            )}
                          </td>
                          <td>
                            <span className={`record-status ${m.isCurrent ? 'recording' : 'finalized'}`}>
                              <span />
                              {m.isCurrent ? `${m.daysCount}d (In progress)` : `${m.daysCount} days recorded`}
                            </span>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="month-jump-btn"
                              title={`View daily records for ${m.fullMonth}`}
                              onClick={() => {
                                setSelectedYear(m.monthKey.slice(0, 4))
                                setSelectedMonth(m.monthKey)
                                setHistoryView('daily')
                              }}
                            >
                              Daily log →
                            </button>
                          </td>
                        </tr>
                      )
                    })}</tbody>
                  </table>
                  {!filteredMonthlyRecords.length && <div className="table-empty">Monthly records will appear as daily logs are recorded.</div>}
                </div>
                <p className="table-note"><ShieldCheck size={14} /> Monthly metrics aggregate all verified daily snapshots for each calendar month.</p>
              </>
            ) : (
              <>
                {yearlyRecords.length > 0 && (
                  <Suspense fallback={null}>
                    <YearlyBarChart years={yearlyRecords} fiat={data?.fiat} fiatPref={fiatPref} />
                  </Suspense>
                )}
                <div className="daily-table-wrap">
                  <table className="daily-table">
                    <thead><tr><th>YEAR</th><th>TOTAL EARNED</th><th>DAILY AVG</th><th>COVERAGE</th><th>ACTIONS</th></tr></thead>
                    <tbody>{yearlyRecords.map((y) => {
                      const avgDailyAtomic = y.daysCount > 0 ? (BigInt(y.earnedAtomic) / BigInt(y.daysCount)).toString() : '0'
                      return (
                        <tr key={y.yearKey}>
                          <td>
                            <span className="day-date">{y.yearKey}</span>
                            <small>{y.sampleCount.toLocaleString()} samples</small>
                          </td>
                          <td className="daily-amount">
                            <div>{formatXmr(y.earnedAtomic)} <small>XMR</small></div>
                            {data?.fiat && (
                              <small className="daily-fiat-sub">
                                ≈ {formatFiat(y.earnedAtomic, data.fiat, fiatPref)}
                              </small>
                            )}
                          </td>
                          <td className="daily-amount">
                            <div>{formatXmr(avgDailyAtomic, 6)} <small>XMR/day</small></div>
                            {data?.fiat && (
                              <small className="daily-fiat-sub">
                                ≈ {formatFiat(avgDailyAtomic, data.fiat, fiatPref)}/day
                              </small>
                            )}
                          </td>
                          <td>
                            <span className={`record-status ${y.isCurrent ? 'recording' : 'finalized'}`}>
                              <span />
                              {y.isCurrent
                                ? `${y.monthsCount}mo · ${y.daysCount}d (In progress)`
                                : `${y.monthsCount}mo · ${y.daysCount} days recorded`}
                            </span>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="month-jump-btn"
                              title={`View monthly records for ${y.yearKey}`}
                              onClick={() => {
                                setSelectedYear(y.yearKey)
                                setSelectedMonth('all')
                                setHistoryView('monthly')
                              }}
                            >
                              Monthly log →
                            </button>
                          </td>
                        </tr>
                      )
                    })}</tbody>
                  </table>
                  {!yearlyRecords.length && <div className="table-empty">Yearly records will appear as daily logs are recorded.</div>}
                </div>
                <p className="table-note"><ShieldCheck size={14} /> Yearly metrics aggregate all verified daily snapshots across each calendar year.</p>
              </>
            )}
          </div>

          <aside className="status-panel">
            <div className="section-heading lower-heading"><div><p className="eyebrow">COLLECTOR STATUS</p><h2>System pulse</h2></div><span className={`pulse-icon ${data?.collector.lastError ? 'pulse-error' : ''}`}><Activity size={18} /></span></div>
            <div className="pulse-row"><span><span className={`status-dot ${data?.collector.lastError ? 'dot-error' : ''}`} />POOL API</span><strong>{data?.collector.lastError ? 'CHECK CONNECTION' : 'RESPONDING'}</strong></div>
            <div className="pulse-row"><span><Database size={14} />STORAGE</span><strong>{data?.latest ? 'RECORDING' : 'READY'}</strong></div>
            <div className="pulse-row"><span><Clock3 size={14} />LAST CHECK</span><strong>{latestAge === null ? '—' : `${formatAge(latestAge)} AGO`}</strong></div>
            <div className="pulse-row"><span><Activity size={14} />TOTAL HASHRATE</span><strong className={totalCombinedHashrate > 0 ? 'pulse-hashrate-live' : ''}>{formatHashrate(totalCombinedHashrate)}</strong></div>
            <div className="pulse-row"><span><Cpu size={14} />TOTAL HASHES</span><strong>{formatNumber(Number(data?.latest?.totalHashes || 0))}</strong></div>
            {data?.fiat?.usd ? (
              <div className="pulse-row"><span><Zap size={14} />XMR PRICE</span><strong>${data.fiat.usd.toFixed(2)} · ₹{data.fiat.inr.toLocaleString('en-IN')}</strong></div>
            ) : null}
            <div className="pulse-foot"><span className="pool-pip" /> READ-ONLY · SUPPORTXMR</div>
          </aside>
        </section>

        <section className="withdrawals-panel">
          <div className="section-heading lower-heading">
            <div>
              <p className="eyebrow">POOL PAYOUT LEDGER <span>·</span> SUPPORTXMR</p>
              <h2>Withdrawals &amp; pool fees</h2>
            </div>
            <div className="worker-header-tags">
              {data?.payments && (
                <>
                  <span className="total-hashrate-pill online">
                    <Wallet size={11} />
                    <span className="pill-label">TOTAL WITHDRAWN</span>
                    <strong>{formatXmr(data.payments.totalPaidAtomic, 6)} XMR</strong>
                  </span>
                  <span className="total-hashrate-pill idle">
                    <span className="pill-label">FEES DEDUCTED</span>
                    <strong>{formatXmr(data.payments.totalFeesAtomic, 6)} XMR</strong>
                  </span>
                  <span className="timezone-tag">
                    {data.payments.items.length} {data.payments.items.length === 1 ? 'PAYOUT' : 'PAYOUTS'}
                  </span>
                </>
              )}
            </div>
          </div>

          {data?.payments?.sinceLastWithdrawal && (
            <div className="since-withdrawal-bar">
              <div className="since-withdrawal-left">
                <span className="since-dot" />
                <div>
                  <span className="since-label">EARNED SINCE LAST WITHDRAWAL</span>
                  <small className="since-sub">
                    {formatShortDate(data.payments.sinceLastWithdrawal.sinceAt, timeZone)} → Now · {formatDuration(data.payments.sinceLastWithdrawal.durationMs)}
                  </small>
                </div>
              </div>
              <div className="since-withdrawal-right">
                <strong>{formatXmr(data.payments.sinceLastWithdrawal.earnedAtomic)} <small>XMR</small></strong>
                {data?.fiat && (
                  <small className="daily-fiat-sub">
                    ≈ {formatFiat(data.payments.sinceLastWithdrawal.earnedAtomic, data.fiat, fiatPref)}
                  </small>
                )}
              </div>
            </div>
          )}

          <div className="daily-table-wrap">
            <table className="daily-table withdrawals-table">
              <thead>
                <tr>
                  <th>WITHDRAWAL DATE</th>
                  <th>AMOUNT SENT</th>
                  <th>POOL FEE DEDUCTED</th>
                  <th>EARNED BETWEEN WITHDRAWALS</th>
                </tr>
              </thead>
              <tbody>
                {(data?.payments?.items || []).map((p) => {
                  const hasFee = BigInt(p.feeAtomic || '0') > 0n
                  return (
                    <tr key={`${p.paidAt}-${p.txnHash}`}>
                      <td>
                        <span className="day-date">{formatWithdrawalDate(p.paidAt, timeZone)}</span>
                        {p.txnHash ? (
                          <a
                            className="tx-hash-link"
                            href={`https://xmrchain.net/tx/${p.txnHash}`}
                            target="_blank"
                            rel="noreferrer"
                            title={`View transaction ${p.txnHash}`}
                          >
                            {p.txnHash.slice(0, 10)}…{p.txnHash.slice(-6)} <ArrowUpRight size={11} />
                          </a>
                        ) : (
                          <small>Pool payout</small>
                        )}
                      </td>
                      <td className="daily-amount">
                        <div>{formatXmr(p.amountAtomic)} <small>XMR</small></div>
                        {data?.fiat && (
                          <small className="daily-fiat-sub">
                            ≈ {formatFiat(p.amountAtomic, data.fiat, fiatPref)}
                          </small>
                        )}
                      </td>
                      <td className="daily-amount">
                        <div className={hasFee ? 'fee-deducted-val' : 'fee-zero-val'}>
                          {formatXmr(p.feeAtomic)} <small>XMR</small>
                        </div>
                        <small className="fee-note-sub">
                          {hasFee
                            ? (data?.fiat ? `≈ ${formatFiat(p.feeAtomic, data.fiat, fiatPref)}` : 'Deducted by pool')
                            : 'Pool-covered / 0 tx fee'}
                        </small>
                      </td>
                      <td className="daily-amount">
                        {p.earnedBetweenAtomic !== null && p.prevPaidAt ? (
                          <>
                            <div className="earned-between-val">
                              {formatXmr(p.earnedBetweenAtomic)} <small>XMR</small>
                            </div>
                            <small className="daily-fiat-sub">
                              {formatShortDate(p.prevPaidAt, timeZone)} → {formatShortDate(p.paidAt, timeZone)}
                              {p.durationMs !== null ? ` (${formatDuration(p.durationMs)})` : ''}
                              {data?.fiat ? ` · ≈ ${formatFiat(p.earnedBetweenAtomic, data.fiat, fiatPref)}` : ''}
                            </small>
                            <span className={`earned-source-tag ${p.earnedSource === 'snapshots' ? 'tracked' : 'payout'}`}>
                              {p.earnedSource === 'snapshots' ? 'TRACKED' : 'EST. PAYOUT'}
                            </span>
                          </>
                        ) : (
                          <span className="initial-payout-note">First recorded withdrawal</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {(!data?.payments?.items || data.payments.items.length === 0) && (
              <div className="table-empty">
                No pool withdrawals recorded yet for this address. Payouts will appear here once SupportXMR sends XMR to your wallet.
              </div>
            )}
          </div>
          <p className="table-note">
            <ShieldCheck size={14} /> Withdrawal dates, amounts, and pool tx fees are fetched directly from SupportXMR. Earnings between withdrawals use exact OreLog snapshots when available.
          </p>
        </section>

        <footer className="app-footer"><span>SUPPORTXMR EARNINGS MONITOR</span><span>POOL VALUES REFRESH ON A 60-SECOND CADENCE</span><span>LAST RESPONSE {formattedLatest}</span></footer>
      </main>

      {settingsOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSettingsOpen(false) }}>
        <section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title">
          <div className="dialog-heading">
            <div>
              <p className="eyebrow">DASHBOARD & DATA</p>
              <h2 id="settings-title">{dialogTab === 'settings' ? 'Miner settings' : dialogTab === 'data' ? 'Data management' : 'Security audit log'}</h2>
            </div>
            <button className="icon-button" aria-label="Close settings" onClick={() => setSettingsOpen(false)}><X size={18} /></button>
          </div>

          <div className="dialog-tabs">
            <button type="button" className={`tab-button ${dialogTab === 'settings' ? 'active' : ''}`} onClick={() => setDialogTab('settings')}>Configuration</button>
            <button type="button" className={`tab-button ${dialogTab === 'data' ? 'active' : ''}`} onClick={() => setDialogTab('data')}>Backup & Delete</button>
            <button type="button" className={`tab-button ${dialogTab === 'audit' ? 'active' : ''}`} onClick={() => { setDialogTab('audit'); void loadAuditLogs() }}>Audit Log</button>
          </div>

          {dialogTab === 'settings' ? (
            <form className="setup-form" onSubmit={saveSettings}>
              <label className="field-label" htmlFor="settings-address">Monero wallet address</label>
              <input id="settings-address" autoComplete="off" spellCheck={false} value={addressInput} onChange={(event) => setAddressInput(event.target.value)} required />

              {data?.savedWallets && data.savedWallets.length > 0 && (
                <div className="saved-wallets-picker">
                  <span className="saved-wallets-title">SAVED WALLETS (CLICK TO SWITCH):</span>
                  <div className="saved-wallets-chips">
                    {data.savedWallets.map((w) => (
                      <button
                        key={w}
                        type="button"
                        className={`saved-wallet-chip ${w === data?.settings?.address ? 'active-wallet' : w === addressInput ? 'selected' : ''}`}
                        onClick={() => {
                          setAddressInput(w)
                          if (w !== data?.settings?.address) {
                            switchWalletDirectly(w)
                          }
                        }}
                        title={`Switch to ${w}`}
                      >
                        {w === data?.settings?.address ? '● ACTIVE: ' : '⚡ LOAD: '}{w.slice(0, 8)}…{w.slice(-6)}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <label className="field-label" htmlFor="settings-timezone">Daily log timezone</label>
              <input id="settings-timezone" value={timeZoneInput} onChange={(event) => setTimeZoneInput(event.target.value)} required />
              
              <label className="field-label" htmlFor="settings-fiat">Preferred fiat display currency</label>
              <select
                id="settings-fiat"
                value={fiatPref}
                onChange={(e) => {
                  const val = e.target.value as FiatPref
                  setFiatPref(val)
                  localStorage.setItem('orelog_fiat_pref', val)
                }}
                className="fiat-select"
              >
                <option value="both">Both (USD $ + INR ₹)</option>
                <option value="usd">USD ($) only</option>
                <option value="inr">INR (₹) only</option>
              </select>

              <p className="settings-warning"><ShieldCheck size={15} /> Each wallet's records are preserved separately on the server. Switching wallets seamlessly loads that wallet's history.</p>
              {error && <p className="form-error">{error}</p>}
              <div className="dialog-actions">
                <button className="button button-quiet" type="button" onClick={() => setSettingsOpen(false)}>Cancel</button>
                <button className="button button-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
              </div>
            </form>
          ) : dialogTab === 'data' ? (
            <div className="data-mgmt-section">
              <div className="data-mgmt-card">
                <h3><Download size={15} /> Save / Export Data (JSON)</h3>
                <p>Download a gapless JSON backup of your balance snapshots and daily earnings records.</p>
                <div className="mgmt-controls">
                  <select value={exportScope} onChange={(e) => setExportScope(e.target.value as any)}>
                    <option value="today">Today's Data</option>
                    <option value="date">Specific Date</option>
                    <option value="all">All History</option>
                  </select>
                  {exportScope === 'date' && (
                    <input type="date" value={exportDateInput} onChange={(e) => setExportDateInput(e.target.value)} />
                  )}
                  <button type="button" className="button button-primary" onClick={() => handleExport(exportScope, exportDateInput)}>
                    <Download size={14} /> Download JSON
                  </button>
                </div>
              </div>

              <div className="data-mgmt-card">
                <h3><Trash2 size={15} /> Delete Collected Data</h3>
                <p>Permanently remove recorded snapshots from the database. Useful for clearing test runs or specific dates.</p>
                <div className="mgmt-controls">
                  <select value={deleteScope} onChange={(e) => setDeleteScope(e.target.value as any)}>
                    <option value="today">Today's Data</option>
                    <option value="date">Specific Date</option>
                    <option value="all">All History</option>
                  </select>
                  {deleteScope === 'date' && (
                    <input type="date" value={deleteDateInput} onChange={(e) => setDeleteDateInput(e.target.value)} />
                  )}
                  <button type="button" className="button button-danger" disabled={deleting} onClick={() => handleDelete(deleteScope, deleteDateInput)}>
                    <Trash2 size={14} /> {deleting ? 'Deleting…' : 'Delete Data'}
                  </button>
                </div>
              </div>

              {error && <p className="form-error">{error}</p>}
              <div className="dialog-actions">
                <button className="button button-quiet" type="button" onClick={() => setSettingsOpen(false)}>Close</button>
              </div>
            </div>
          ) : (
            <div className="data-mgmt-section">
              <div className="data-mgmt-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <h3 style={{ margin: 0 }}><ShieldCheck size={15} /> Recent Security &amp; Mutation Events</h3>
                  <button type="button" className="icon-action-button" onClick={() => void loadAuditLogs()} title="Refresh audit log">
                    <RefreshCw size={13} className={auditLoading ? 'spin' : ''} />
                  </button>
                </div>
                <p>Logs settings changes, exports, deletes, and blocked requests (capped at 4 MB on disk, zero RAM).</p>
                <div className="audit-log-list">
                  {auditLogs.map((entry, idx) => (
                    <div key={`${entry.at}-${idx}`} className={`audit-log-item ${entry.status >= 400 ? 'audit-warn' : ''}`}>
                      <div className="audit-log-top">
                        <span className={`audit-status s-${Math.floor(entry.status / 100)}xx`}>{entry.status}</span>
                        <strong>{entry.method} {entry.path}</strong>
                        <span className="audit-ip">{entry.ip}</span>
                      </div>
                      <div className="audit-log-meta">
                        <span>{formatWithdrawalDate(entry.at, timeZone)}</span>
                        <span>{String(entry.detail?.action || '')}{entry.detail?.scope ? ` (${String(entry.detail.scope)})` : ''}</span>
                      </div>
                    </div>
                  ))}
                  {!auditLoading && auditLogs.length === 0 && (
                    <div className="table-empty">No audit events recorded yet.</div>
                  )}
                </div>
              </div>
              <div className="dialog-actions">
                <button className="button button-quiet" type="button" onClick={() => setSettingsOpen(false)}>Close</button>
              </div>
            </div>
          )}
        </section>
      </div>}

      {walletModalOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setWalletModalOpen(false) }}>
        <section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="wallet-modal-title">
          <div className="dialog-heading">
            <div>
              <p className="eyebrow">SAVED PROFILES & MULTI-WALLET</p>
              <h2 id="wallet-modal-title">Switch Monero Wallet</h2>
            </div>
            <button className="icon-button" aria-label="Close" onClick={() => setWalletModalOpen(false)}><X size={18} /></button>
          </div>

          <div className="wallet-modal-section">
            <p className="setup-copy" style={{ margin: 0 }}>
              OreLog isolates all balance snapshots and daily logs per address on your Oracle server. Select any saved wallet or connect a new one.
            </p>

            <div className="wallet-card-list">
              {(data?.savedWallets?.length ? data.savedWallets : (data?.settings?.address ? [data.settings.address] : [])).map((w) => {
                const isActive = w === data?.settings?.address
                return (
                  <div key={w} className={`wallet-card-item ${isActive ? 'active' : ''}`}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, overflow: 'hidden', flex: 1 }}>
                      <span className="wallet-card-addr">{w}</span>
                      {isActive ? (
                        <span className="wallet-card-status">● CURRENTLY ACTIVE</span>
                      ) : (
                        <span style={{ font: '500 9px/1 var(--mono)', color: 'var(--quiet)' }}>SAVED ON SERVER</span>
                      )}
                    </div>
                    {!isActive && (
                      <button
                        type="button"
                        className="wallet-card-switch-btn"
                        onClick={() => {
                          setWalletModalOpen(false)
                          void switchWalletDirectly(w)
                        }}
                        disabled={saving}
                      >
                        Load This Wallet
                      </button>
                    )}
                  </div>
                )
              })}
            </div>

            <form
              className="wallet-new-box"
              onSubmit={(e) => {
                e.preventDefault()
                if (newWalletInput.trim()) {
                  setWalletModalOpen(false)
                  const target = newWalletInput.trim()
                  setNewWalletInput('')
                  void switchWalletDirectly(target)
                }
              }}
            >
              <span className="wallet-new-title">+ CONNECT ANOTHER WALLET ADDRESS</span>
              <input
                autoComplete="off"
                spellCheck={false}
                value={newWalletInput}
                onChange={(event) => setNewWalletInput(event.target.value)}
                placeholder="Paste new Monero address (4... or 8...)"
                required
              />
              <button className="button button-primary" type="submit" disabled={saving}>
                {saving ? <RefreshCw className="spin" size={14} /> : <Wallet size={14} />} {saving ? 'Connecting…' : 'Connect & Switch to This Wallet'}
              </button>
            </form>

            <div className="dialog-actions">
              <button className="button button-quiet" type="button" onClick={() => setWalletModalOpen(false)}>Close</button>
            </div>
          </div>
        </section>
      </div>}

      {unlockModalOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setUnlockModalOpen(false) }}>
        <section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="unlock-modal-title">
          <div className="dialog-heading">
            <div>
              <p className="eyebrow">ADMIN PROTECTION</p>
              <h2 id="unlock-modal-title">Unlock OreLog Admin</h2>
            </div>
            <button className="icon-button" aria-label="Close" onClick={() => setUnlockModalOpen(false)}><X size={18} /></button>
          </div>
          <form className="setup-form" onSubmit={handleUnlock}>
            <p className="setup-copy" style={{ margin: '0 0 8px' }}>
              Enter your admin password to modify settings, switch wallets, export backups, delete data, or view the security audit log.
            </p>
            <label className="field-label" htmlFor="admin-password-input">Admin password</label>
            <input
              id="admin-password-input"
              type="password"
              autoFocus
              value={passwordInput}
              onChange={(event) => setPasswordInput(event.target.value)}
              placeholder="Enter admin password"
              required
            />
            {unlockError && <p className="form-error">{unlockError}</p>}
            <div className="dialog-actions">
              <button className="button button-quiet" type="button" onClick={() => setUnlockModalOpen(false)}>Cancel</button>
              <button className="button button-primary" type="submit" disabled={unlocking}>
                <ShieldCheck size={14} /> {unlocking ? 'Unlocking…' : 'Unlock Admin'}
              </button>
            </div>
          </form>
        </section>
      </div>}
    </div>
  )
}

function Brand() {
  return <div className="brand"><span className="brand-mark"><Zap size={16} fill="currentColor" /></span><span>ORE<span className="brand-light">LOG</span></span></div>
}

function Metric({
  label,
  value,
  fiatValue,
  unit,
  icon,
  accent,
}: {
  label: string
  value: string
  fiatValue?: string | null
  unit: string
  icon: React.ReactNode
  accent: string
}) {
  return (
    <article className={`metric-card metric-${accent}`}>
      <div className="metric-label">
        <span>{label}</span>
        <span className="metric-icon">{icon}</span>
      </div>
      <div className="metric-value">
        <span>{value}</span>
        <small>{unit}</small>
      </div>
      {fiatValue && <div className="metric-fiat-sub">≈ {fiatValue}</div>}
    </article>
  )
}

function formatAge(seconds: number) {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`
}

function formatDuration(ms: number) {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const days = Math.floor(totalSec / 86400)
  const hours = Math.floor((totalSec % 86400) / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

function formatWithdrawalDate(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso))
}

function formatShortDate(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    month: 'short',
    day: '2-digit',
  }).format(new Date(iso))
}

export default App
