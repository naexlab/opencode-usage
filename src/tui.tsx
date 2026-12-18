import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { Show, createSignal } from "solid-js"

type Meter = { percent: number; limited: boolean; resetsAt: number }
type GoUsage = { rolling: Meter; weekly: Meter; monthly: Meter }
type Limits = {
  workspace: { id: string; name?: string; usageURL: string }
  go?: GoUsage
  budgets: unknown[]
}
type TokenUsage = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}
type ModelUsage = {
  model: { id: string; providerID: string; variant?: string }
  steps: number
  tokens: TokenUsage
  cost: number
}
type Stats = {
  range: { from: number; to: number }
  tokens: TokenUsage
  models: ModelUsage[]
  sessions?: number
  steps?: number
  cost?: number
}
type ModelRow = { id: string; tokens: number; percent: number; steps: number }
type ModelStats = { total: number; rows: ModelRow[] }
type ConsoleUsage = { range: string; total: number; goTotal: number; goRows: ModelRow[] }
type SourceKind = "console" | "local"
type Status = "loading" | "ready" | "unavailable" | "error"

const GO_PROVIDER = "opencode-go"
const CONSOLE_EXPORT_URL = "https://opencode.ai/console/api/v2/usage/export"
const GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models"
const CONSOLE_RANGES = new Set(["7d", "30d", "90d"])
const REFRESH_MS = 60_000
const SIDEBAR_NAME_WIDTH = 20
const DIALOG_NAME_WIDTH = 24

function readKeyFile(): { consoleApiKey?: string; consoleRange?: string } | null {
  try {
    const dir = process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`
    const raw = readFileSync(`${dir}/opencode/go-usage.json`, "utf8")
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

function remaining(meter: Meter) {
  return Math.max(0, Math.round(100 - meter.percent))
}

function pad2(value: number) {
  return String(value).padStart(2, "0")
}

function formatDate(ms: number) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function formatReset(ms: number) {
  const date = new Date(ms)
  const now = new Date()
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return `today ${time}`
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time}`
}

function bar(percent: number, width = 16) {
  const value = Math.max(0, Math.min(100, percent))
  const filled = Math.round((value / 100) * width)
  return "█".repeat(filled) + "░".repeat(width - filled)
}

function tokenTotal(tokens: TokenUsage | undefined) {
  if (!tokens) return 0
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

function formatTokens(count: number) {
  if (!Number.isFinite(count) || count <= 0) return "0"
  if (count >= 999.95e9) return `${(count / 1e12).toFixed(2)}T`
  if (count >= 1e9) return `${(count / 1e9).toFixed(count >= 1e10 ? 1 : 2)}B`
  if (count >= 999.95e6) return `${(count / 1e9).toFixed(2)}B`
  if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M`
  if (count >= 999.95e3) return `${(count / 1e6).toFixed(1)}M`
  if (count >= 1e3) return `${(count / 1e3).toFixed(1)}K`
  return String(Math.round(count))
}

function formatPercent(percent: number) {
  if (percent > 0 && percent < 0.05) return "<0.1%"
  return `${percent.toFixed(1)}%`
}

function truncate(text: string, max: number) {
  if (text.length <= max) return text
  return `${text.slice(0, max - 3)}...`
}

function shortError(reason: unknown) {
  const text = reason instanceof Error ? reason.message : String(reason)
  return truncate(text, 60)
}

function modelStats(stats: Stats | undefined, provider?: string): ModelStats {
  if (!stats) return { total: 0, rows: [] }
  const items = provider ? stats.models.filter((item) => item.model.providerID === provider) : stats.models
  const total = provider ? items.reduce((sum, item) => sum + tokenTotal(item.tokens), 0) : tokenTotal(stats.tokens)
  const grouped = new Map<string, { tokens: number; steps: number }>()
  for (const item of items) {
    const id = item.model.id || item.model.providerID || "unknown"
    const entry = grouped.get(id) ?? { tokens: 0, steps: 0 }
    entry.tokens += tokenTotal(item.tokens)
    entry.steps += item.steps
    grouped.set(id, entry)
  }
  const rows = [...grouped.entries()]
    .filter(([, value]) => value.tokens > 0)
    .map(([id, value]) => ({
      id,
      tokens: value.tokens,
      steps: value.steps,
      percent: total > 0 ? (value.tokens / total) * 100 : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 5)
  return { total, rows }
}

function parseCsv(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => line.split(","))
}

function parseConsoleUsage(text: string, range: string, goModelIds: Set<string>): ConsoleUsage {
  const rows = parseCsv(text)
  const header = rows[0] ?? []
  const column = (name: string) => header.indexOf(name)
  const go = new Map<string, number>()
  let goTotal = 0
  let total = 0
  for (const row of rows.slice(1)) {
    const value = (name: string) => {
      const index = column(name)
      const parsed = index >= 0 ? Number(row[index]) : NaN
      return Number.isFinite(parsed) ? parsed : 0
    }
    const provider = row[column("provider")] ?? ""
    const model = row[column("model")] ?? ""
    if (!model) continue
    const tokens =
      value("input_tokens") +
      value("output_tokens") +
      value("cache_read_tokens") +
      value("cache_write_5m_tokens") +
      value("cache_write_1h_tokens")
    total += tokens
    const isGo = provider === GO_PROVIDER || goModelIds.has(model)
    if (isGo) {
      goTotal += tokens
      go.set(model, (go.get(model) ?? 0) + tokens)
    }
  }
  const rowsOut: ModelRow[] = [...go.entries()]
    .filter(([, tokens]) => tokens > 0)
    .map(([id, tokens]) => ({ id, tokens, percent: goTotal > 0 ? (tokens / goTotal) * 100 : 0, steps: 0 }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 5)
  return { range, total, goTotal, goRows: rowsOut }
}

export default Plugin.define({
  id: "local.go-usage",
  async setup(context) {
    const keyFile = readKeyFile()
    const consoleApiKey =
      (context.options?.consoleApiKey as string | undefined) ??
      process.env.OPENCODE_CONSOLE_API_KEY ??
      keyFile?.consoleApiKey
    const consoleRangeOption =
      (context.options?.consoleRange as string | undefined) ??
      process.env.OPENCODE_CONSOLE_RANGE ??
      keyFile?.consoleRange ??
      "30d"
    const consoleRange = CONSOLE_RANGES.has(consoleRangeOption) ? consoleRangeOption : "30d"

    const [limits, setLimits] = createSignal<Limits | null>(null)
    const [limitsStatus, setLimitsStatus] = createSignal<Status>("loading")
    const [stats, setStats] = createSignal<Stats | null>(null)
    const [statsStatus, setStatsStatus] = createSignal<Status>("loading")
    const [consoleUsage, setConsoleUsage] = createSignal<ConsoleUsage | null>(null)
    const [consoleError, setConsoleError] = createSignal<string | null>(
      consoleApiKey ? null : "no Console API key configured (options, OPENCODE_CONSOLE_API_KEY, or go-usage.json)",
    )
    const goModelIds = new Set<string>()
    const location = context.location ?? context.data.location.default()

    let disposed = false
    let refreshing = false
    let refreshTimer: ReturnType<typeof setTimeout> | undefined

    async function fetchExportText(): Promise<string> {
      const response = await fetch(`${CONSOLE_EXPORT_URL}?range=${consoleRange}`, {
        headers: { Authorization: `Bearer ${consoleApiKey}` },
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      return response.text()
    }

    async function fetchGoModelIds(): Promise<string[]> {
      const response = await fetch(GO_MODELS_URL, {
        headers: { Authorization: `Bearer ${consoleApiKey}` },
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const json = (await response.json()) as { data?: unknown } | unknown[]
      const items = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : []
      const ids: string[] = []
      for (const item of items) {
        if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          ids.push((item as { id: string }).id)
        }
      }
      return ids
    }

    function refresh() {
      if (disposed || refreshing) return Promise.resolve()
      refreshing = true
      const tasks: Promise<unknown>[] = []

      tasks.push(
        (async () => {
          try {
            const response = await context.client.experimental.usage.limits({ location })
            if (disposed) return
            const data = response.data as Limits | null
            if (JSON.stringify(data) !== JSON.stringify(limits())) setLimits(data)
            setLimitsStatus(data?.go ? "ready" : "unavailable")
          } catch (error) {
            if (disposed) return
            setLimitsStatus("error")
            console.warn("[go-usage] failed to load usage limits", error)
          }
        })(),
      )

      tasks.push(
        (async () => {
          try {
            const data = (await context.client.experimental.session.stats({ tools: "none" })) as Stats
            if (disposed) return
            if (JSON.stringify(data) !== JSON.stringify(stats())) setStats(data)
            setStatsStatus("ready")
          } catch (error) {
            if (disposed) return
            setStatsStatus("error")
            console.warn("[go-usage] failed to load session stats", error)
          }
        })(),
      )

      if (consoleApiKey) {
        tasks.push(
          (async () => {
            try {
              const text = await fetchExportText()
              const ids = await fetchGoModelIds().catch(() => [] as string[])
              if (disposed) return
              for (const id of ids) goModelIds.add(id)
              setConsoleUsage(parseConsoleUsage(text, consoleRange, goModelIds))
              setConsoleError(null)
            } catch (error) {
              if (disposed) return
              setConsoleError(shortError(error))
              console.warn("[go-usage] failed to load Console usage", error)
            }
          })(),
        )
      } else {
        setConsoleError("no Console API key configured (options, OPENCODE_CONSOLE_API_KEY, or go-usage.json)")
      }

      return Promise.allSettled(tasks).then(() => {
        refreshing = false
      })
    }

    function usingConsole() {
      return consoleApiKey !== undefined && consoleError() === null && consoleUsage() !== null
    }

    function goDisplay(): ModelStats & { source: SourceKind } {
      if (usingConsole()) {
        const usage = consoleUsage() as ConsoleUsage
        return { total: usage.goTotal, rows: usage.goRows, source: "console" }
      }
      const local = modelStats(stats(), GO_PROVIDER)
      return { total: local.total, rows: local.rows, source: "local" }
    }

    function allStats(): ModelStats {
      return modelStats(stats())
    }

    function meterColor(meter: Meter) {
      const left = remaining(meter)
      if (meter.limited || left <= 0) return context.theme.text.feedback.error.base
      if (left <= 10) return context.theme.text.feedback.warning.base
      return context.theme.text.base
    }

    function summaryColor(go: GoUsage) {
      const meters = [go.rolling, go.weekly, go.monthly]
      if (meters.some((meter) => meter.limited || remaining(meter) <= 0)) {
        return context.theme.text.feedback.error.base
      }
      if (meters.some((meter) => remaining(meter) <= 10)) {
        return context.theme.text.feedback.warning.base
      }
      return context.theme.text.muted
    }

    function totalLabel() {
      return stats() ? formatTokens(tokenTotal(stats()?.tokens)) : "--"
    }

    function Summary(props: { compact?: boolean }) {
      return (
        <Show
          when={limits()?.go}
          fallback={
            <Show
              when={stats()}
              fallback={
                <Show when={limitsStatus() === "error" && statsStatus() === "error"}>
                  <text fg={context.theme.text.feedback.warning.base}>Usage --</text>
                </Show>
              }
            >
              {(value) => (
                <text fg={context.theme.text.muted}>Usage {formatTokens(tokenTotal(value().tokens))} tok</text>
              )}
            </Show>
          }
        >
          {(go) => (
            <text fg={summaryColor(go())}>
              {props.compact
                ? `Go 5h ${remaining(go().rolling)}% wk ${remaining(go().weekly)}% mo ${remaining(go().monthly)}% · ${totalLabel()} tok`
                : `Go left 5h ${remaining(go().rolling)}% · wk ${remaining(go().weekly)}% · mo ${remaining(go().monthly)}% · ${totalLabel()} tok`}
            </text>
          )}
        </Show>
      )
    }

    function SidebarUsage() {
      const go = () => goDisplay()
      return (
        <box flexDirection="column" gap={1} marginTop={1}>
          <Show when={limits()?.go}>
            {(limitsData) => (
              <box flexDirection="column">
                <text fg={context.theme.text.muted}>Go allowance left</text>
                <text fg={meterColor(limitsData().rolling)}>{`${"5-hour".padEnd(7, " ")} ${(remaining(limitsData().rolling) + "%").padEnd(4, " ")} ${bar(remaining(limitsData().rolling), 18)}`}</text>
                <text fg={meterColor(limitsData().weekly)}>{`${"weekly".padEnd(7, " ")} ${(remaining(limitsData().weekly) + "%").padEnd(4, " ")} ${bar(remaining(limitsData().weekly), 18)}`}</text>
                <text fg={meterColor(limitsData().monthly)}>{`${"monthly".padEnd(7, " ")} ${(remaining(limitsData().monthly) + "%").padEnd(4, " ")} ${bar(remaining(limitsData().monthly), 18)}`}</text>
              </box>
            )}
          </Show>
          <Show when={usingConsole() || stats()}>
            {() => (
              <box flexDirection="column">
                <text fg={context.theme.text.muted}>Go tokens ({go().source === "console" ? consoleRange : "local"})</text>
                <text fg={context.theme.text.muted}>Top 5 Go models</text>
                <Show
                  when={go().rows.length > 0}
                  fallback={<text fg={context.theme.text.muted}>No Go model usage yet</text>}
                >
                  {go().rows.map((row, index) => (
                    <text fg={context.theme.text.base}>
                      {`${index + 1}. ${truncate(row.id, SIDEBAR_NAME_WIDTH).padEnd(SIDEBAR_NAME_WIDTH, " ")} ${formatTokens(row.tokens).padStart(6, " ")} ${formatPercent(row.percent).padStart(6, " ")}`}
                    </text>
                  ))}
                </Show>
              </box>
            )}
          </Show>
          <Show when={statsStatus() === "error" && !stats()}>
            <text fg={context.theme.text.feedback.warning.base}>Token stats unavailable</text>
          </Show>
        </box>
      )
    }

    function MeterRow(props: { label: string; meter: Meter }) {
      const left = () => remaining(props.meter)
      const cells = () =>
        `${props.label.padEnd(7, " ")} left ${(left() + "%").padEnd(4, " ")}  ${bar(left())}${props.meter.limited ? "  limit reached" : ""}`
      return (
        <box flexDirection="row" gap={2}>
          <text fg={meterColor(props.meter)}>{cells()}</text>
          <text fg={context.theme.text.muted}>resets {formatReset(props.meter.resetsAt)}</text>
        </box>
      )
    }

    function ModelTableRow(props: { index: number; row: ModelRow }) {
      const cells = () =>
        `${props.index + 1}. ${truncate(props.row.id, DIALOG_NAME_WIDTH).padEnd(DIALOG_NAME_WIDTH, " ")}  ${formatTokens(props.row.tokens).padStart(6, " ")}  ${formatPercent(props.row.percent).padStart(6, " ")}`
      return <text fg={context.theme.text.base}>{cells()}</text>
    }

    function ModelTable(props: { rows: ModelRow[]; empty: string }) {
      return (
        <box flexDirection="column">
          <Show when={props.rows.length > 0} fallback={<text fg={context.theme.text.muted}>{props.empty}</text>}>
            <text fg={context.theme.text.muted}>{`#  ${"Model".padEnd(DIALOG_NAME_WIDTH, " ")}  ${"Tokens".padStart(6, " ")}  ${"Share".padStart(6, " ")}`}</text>
            {props.rows.map((row, index) => (
              <ModelTableRow index={index} row={row} />
            ))}
          </Show>
        </box>
      )
    }

    function UsageDialog() {
      const ctx = usePlugin()
      const go = () => goDisplay()
      return (
        <box flexDirection="column" gap={1} paddingLeft={3} paddingRight={3} paddingTop={1} paddingBottom={2}>
          <Show
            when={limits()?.go}
            fallback={
              <Show
                when={limitsStatus() === "error"}
                fallback={<text fg={context.theme.text.muted}>No OpenCode Go subscription on this workspace.</text>}
              >
                <text fg={context.theme.text.muted}>Failed to load OpenCode Go allowance. Check your OpenCode sign-in and try again.</text>
              </Show>
            }
          >
            {(limitsData) => (
              <box flexDirection="column" gap={1}>
                <text fg={context.theme.text.base}>OpenCode Go · {limits()?.workspace.name ?? "Default"} (remaining allowance)</text>
                <box flexDirection="column">
                  <MeterRow label="5-hour" meter={limitsData().rolling} />
                  <MeterRow label="Weekly" meter={limitsData().weekly} />
                  <MeterRow label="Monthly" meter={limitsData().monthly} />
                </box>
              </box>
            )}
          </Show>

          <Show when={usingConsole() || stats()}>
            {(value) => (
              <box flexDirection="column">
                <Show
                  when={go().source === "console"}
                  fallback={
                    <text fg={context.theme.text.base}>OpenCode Go · local session usage · Total {formatTokens(go().total)}</text>
                  }
                >
                  <text fg={context.theme.text.base}>OpenCode Go · workspace usage (Console, last {consoleRange}) · Total {formatTokens(go().total)}</text>
                </Show>
                <Show when={consoleError() !== null}>
                  <text fg={context.theme.text.muted}>Console usage unavailable ({consoleError()}) — showing local data.</text>
                </Show>
                <text fg={context.theme.text.muted}>Top 5 Go models · share of Go tokens</text>
                <ModelTable rows={go().rows} empty="No OpenCode Go model usage yet." />
              </box>
            )}
          </Show>

          <Show when={stats()}>
            {(value) => (
              <box flexDirection="column">
                <text fg={context.theme.text.base}>All providers · token usage (local sessions since {formatDate(value().range.from)}) · Total {formatTokens(allStats().total)}</text>
                <text fg={context.theme.text.muted}>input {formatTokens(value().tokens.input)} · output {formatTokens(value().tokens.output)} · reasoning {formatTokens(value().tokens.reasoning)} · cache read {formatTokens(value().tokens.cache.read)} · cache write {formatTokens(value().tokens.cache.write)}</text>
                <text fg={context.theme.text.muted}>Top 5 models · all providers</text>
                <ModelTable rows={allStats().rows} empty="No model usage yet." />
              </box>
            )}
          </Show>
          <Show when={statsStatus() === "error" && !stats()}>
            <text fg={context.theme.text.feedback.warning.base}>Failed to load local token statistics.</text>
          </Show>

          <text fg={ctx.theme.text.muted}>Source: {usingConsole() ? "Console workspace" : "local session stats"} + local models · refresh 60s · Esc to close</text>
        </box>
      )
    }

    const claims = [
      context.ui.slot({ append: "home.footer.status", render: () => <Summary /> }),
      context.ui.slot({ append: "prompt.footer.status", render: () => <Summary compact /> }),
      context.ui.slot({ append: "sidebar.content", render: () => <SidebarUsage /> }),
    ]

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "usage.show",
          title: "Show usage",
          group: "Go",
          palette: true,
          slash: { name: "usage" },
          run: async () => {
            void refresh()
            context.ui.dialog.show(() => <UsageDialog />)
            context.ui.dialog.set({ size: "large", centered: true })
          },
        },
      ],
    }))

    void refresh()
    const timer = setInterval(() => void refresh(), REFRESH_MS)
    const stopSucceeded = context.data.on("session.execution.succeeded", () => {
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void refresh()
      }, 1500)
    })

    return () => {
      disposed = true
      clearInterval(timer)
      if (refreshTimer) clearTimeout(refreshTimer)
      stopSucceeded()
      for (const unregister of claims) unregister()
    }
  },
})
