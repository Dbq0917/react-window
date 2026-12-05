import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type UIEvent
} from "react";
import {
  List,
  useDynamicRowHeight,
  useListRef,
  type RowComponentProps
} from "react-window";
import {
  clampScrollTop,
  findKeyIndex,
  getBrowserScrollPlaceStorage,
  loadScrollPlace,
  saveScrollPlace,
  DEFAULT_SCROLL_PLACE_TTL_MS,
  type ScrollPlaceStorage
} from "./scrollPlace";

const INITIAL_LOG_COUNT = 32_000;
const PREPEND_COUNT = 12;
const PREPEND_INTERVAL_MS = 60_000;
const LIST_HEIGHT = 560;

type LogLevel = "info" | "warn" | "error";
type LogStatus = "success" | "pending" | "failed";
type LevelFilter = "all" | LogLevel;

type PaymentLog = {
  id: string;
  createdAt: number;
  level: LogLevel;
  amountCents: number;
  status: LogStatus;
  channel: string;
  counterparty: string;
  reference: string;
  message: string;
};

type FilterState = {
  level: LevelFilter;
  query: string;
};

type RestoreNote =
  | { kind: "idle" }
  | { kind: "none" }
  | { kind: "restored"; key: string; offset: number }
  | { kind: "missing"; key: string };

type LogRowProps = {
  logs: readonly PaymentLog[];
  onOpenLog: (log: PaymentLog, rowElement: HTMLElement) => void;
};

const CHANNELS = ["支付宝", "微信支付", "银联快捷", "企业网银", "余额支付"];
const COUNTERPARTIES = [
  "杭州云栖商贸有限公司",
  "深圳南山科技服务部",
  "上海浦东物流有限公司",
  "北京中关村信息技术",
  "广州天河零售连锁",
  "成都锦江餐饮管理"
];
const LEVEL_MESSAGES: Record<LogLevel, string[]> = {
  info: [
    "支付流水已入账，对账批次正常推进",
    "渠道回调成功，交易状态更新为完成",
    "定时对账任务扫描到新增流水，等待核对",
    "退款申请已受理，等待渠道处理结果"
  ],
  warn: [
    "渠道响应超时，已发起第 2 次查询",
    "金额与订单快照不一致，转入人工核对",
    "同一付款方短时间内多笔交易，触发风控提示",
    "对账文件缺少部分流水，已请求渠道补传"
  ],
  error: [
    "支付通道返回 500，交易失败并已记录",
    "对账差异超过阈值，冻结对应结算批次",
    "签名校验失败，回调被拒绝",
    "账户余额不足，代扣交易失败"
  ]
};
const STATUS_BY_LEVEL: Record<LogLevel, LogStatus[]> = {
  info: ["success", "success", "pending"],
  warn: ["pending", "failed", "success"],
  error: ["failed", "failed", "pending"]
};

function mulberry32(seed: number) {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function createInitialLogs(count: number): PaymentLog[] {
  const random = mulberry32(0x5eed_1234);
  const now = Date.now();
  const levels: LogLevel[] = ["info", "info", "info", "warn", "error"];
  return Array.from({ length: count }, (_, index) => {
    const level = levels[Math.floor(random() * levels.length)];
    const statuses = STATUS_BY_LEVEL[level];
    const status = statuses[Math.floor(random() * statuses.length)];
    const messagePool = LEVEL_MESSAGES[level];
    return {
      id: `PAY-${String(7_000_000 + index).padStart(9, "0")}`,
      createdAt: now - index * 43_000 - Math.floor(random() * 15_000),
      level,
      amountCents: 100 + Math.floor(random() * 9_000_000),
      status,
      channel: CHANNELS[Math.floor(random() * CHANNELS.length)],
      counterparty:
        COUNTERPARTIES[Math.floor(random() * COUNTERPARTIES.length)],
      reference: `RF${String(20261206000000 + index).slice(-14)}`,
      message: messagePool[Math.floor(random() * messagePool.length)]
    };
  });
}

function createPrependedLogs(count: number, sequence: number): PaymentLog[] {
  const random = mulberry32((sequence * 2654435761) >>> 0);
  const now = Date.now();
  return Array.from({ length: count }, (_, index) => {
    const level: LogLevel =
      random() < 0.8 ? "info" : random() < 0.6 ? "warn" : "error";
    const messagePool = LEVEL_MESSAGES[level];
    return {
      id: `PAY-NEW-${String(sequence * 1000 + index).padStart(8, "0")}`,
      createdAt: now - index * 1000,
      level,
      amountCents: 100 + Math.floor(random() * 9_000_000),
      status: "success",
      channel: CHANNELS[Math.floor(random() * CHANNELS.length)],
      counterparty:
        COUNTERPARTIES[Math.floor(random() * COUNTERPARTIES.length)],
      reference: `RFNEW${String(sequence * 100 + index).padStart(10, "0")}`,
      message: messagePool[Math.floor(random() * messagePool.length)]
    };
  });
}

function filterLogs(
  logs: readonly PaymentLog[],
  filter: FilterState
): PaymentLog[] {
  const query = filter.query.trim().toLowerCase();
  return logs.filter((log) => {
    if (filter.level !== "all" && log.level !== filter.level) {
      return false;
    }
    if (query === "") {
      return true;
    }
    return (
      log.id.toLowerCase().includes(query) ||
      log.reference.toLowerCase().includes(query) ||
      log.counterparty.toLowerCase().includes(query) ||
      log.message.toLowerCase().includes(query) ||
      log.channel.toLowerCase().includes(query)
    );
  });
}

function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

function formatAmount(amountCents: number): string {
  return `¥${(amountCents / 100).toFixed(2)}`;
}

const LEVEL_LABEL: Record<LogLevel, string> = {
  info: "信息",
  warn: "警告",
  error: "错误"
};

const STATUS_LABEL: Record<LogStatus, string> = {
  success: "成功",
  pending: "处理中",
  failed: "失败"
};

const LEVEL_COLOR: Record<LogLevel, string> = {
  info: "#1d4ed8",
  warn: "#b45309",
  error: "#b91c1c"
};

const LEVEL_BG: Record<LogLevel, string> = {
  info: "#dbeafe",
  warn: "#fef3c7",
  error: "#fee2e2"
};

const STATUS_COLOR: Record<LogStatus, string> = {
  success: "#15803d",
  pending: "#b45309",
  failed: "#b91c1c"
};

const STATUS_BG: Record<LogStatus, string> = {
  success: "#dcfce7",
  pending: "#fef3c7",
  failed: "#fee2e2"
};

function findAnchorRow(
  scroller: HTMLElement
): { id: string; offset: number } | null {
  const scrollerTop = scroller.getBoundingClientRect().top;
  const rows = Array.from(
    scroller.querySelectorAll<HTMLElement>("[data-log-id]")
  );
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > scrollerTop + 1) {
      return {
        id: row.dataset.logId ?? "",
        offset: Math.max(0, rect.top - scrollerTop)
      };
    }
  }
  return null;
}

function correctAnchorOffset(
  scroller: HTMLElement,
  key: string,
  targetOffset: number,
  onSettled?: () => void
): () => void {
  let frame = 0;
  let cancelled = false;
  let stableFrames = 0;
  const deadline = Date.now() + 1500;

  const tick = () => {
    if (cancelled) {
      return;
    }
    const row = scroller.querySelector<HTMLElement>(
      `[data-log-id="${CSS.escape(key)}"]`
    );
    if (row) {
      const rowTop =
        row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const delta = rowTop - targetOffset;
      if (Math.abs(delta) > 1) {
        scroller.scrollTop = clampScrollTop(
          scroller.scrollTop + delta,
          scroller.scrollHeight,
          scroller.clientHeight
        );
        stableFrames = 0;
      } else {
        stableFrames += 1;
        if (stableFrames >= 3) {
          onSettled?.();
          return;
        }
      }
    }
    if (Date.now() >= deadline) {
      onSettled?.();
      return;
    }
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);

  return () => {
    cancelled = true;
    cancelAnimationFrame(frame);
  };
}

function LogRow({
  ariaAttributes,
  index,
  style,
  logs,
  onOpenLog
}: RowComponentProps<LogRowProps>) {
  const log = logs[index];
  if (!log) {
    return null;
  }
  return (
    <div
      {...ariaAttributes}
      data-log-id={log.id}
      data-log-index={index}
      data-testid="log-row"
      onClick={(event) => onOpenLog(log, event.currentTarget)}
      style={{
        ...style,
        display: "flex",
        alignItems: "center",
        gap: 12,
        boxSizing: "border-box",
        padding: "8px 14px",
        borderBottom: "1px solid #e2e8f0",
        background: "#ffffff",
        cursor: "pointer",
        fontSize: 13,
        color: "#0f172a"
      }}
      onMouseEnter={(event) => {
        event.currentTarget.style.background = "#f8fafc";
      }}
      onMouseLeave={(event) => {
        event.currentTarget.style.background = "#ffffff";
      }}
    >
      <span
        style={{
          width: 148,
          flex: "0 0 auto",
          color: "#475569",
          fontVariantNumeric: "tabular-nums"
        }}
      >
        {formatTimestamp(log.createdAt)}
      </span>
      <span
        style={{
          width: 132,
          flex: "0 0 auto",
          fontFamily: "monospace",
          fontSize: 12
        }}
      >
        {log.id}
      </span>
      <span
        style={{
          width: 44,
          flex: "0 0 auto",
          textAlign: "center",
          borderRadius: 999,
          padding: "2px 0",
          fontSize: 12,
          fontWeight: 600,
          color: LEVEL_COLOR[log.level],
          background: LEVEL_BG[log.level]
        }}
      >
        {LEVEL_LABEL[log.level]}
      </span>
      <span
        style={{
          width: 190,
          flex: "0 0 auto",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap"
        }}
      >
        {log.counterparty}
      </span>
      <span style={{ flex: "1 1 auto", minWidth: 0, lineHeight: 1.4 }}>
        {log.message}
      </span>
      <span
        style={{
          width: 96,
          flex: "0 0 auto",
          textAlign: "right",
          fontVariantNumeric: "tabular-nums",
          fontWeight: 600
        }}
      >
        {formatAmount(log.amountCents)}
      </span>
      <span
        style={{
          width: 56,
          flex: "0 0 auto",
          textAlign: "center",
          borderRadius: 999,
          padding: "2px 0",
          fontSize: 12,
          color: STATUS_COLOR[log.status],
          background: STATUS_BG[log.status]
        }}
      >
        {STATUS_LABEL[log.status]}
      </span>
    </div>
  );
}

type LogListPaneProps = {
  logs: readonly PaymentLog[];
  filter: FilterState;
  scope: string;
  storage: ScrollPlaceStorage | null;
  onFilterChange: (filter: FilterState) => void;
  onPrepend: (count: number) => void;
  onOpenLog: (log: PaymentLog) => void;
};

function LogListPane({
  logs,
  filter,
  scope,
  storage,
  onFilterChange,
  onPrepend,
  onOpenLog
}: LogListPaneProps) {
  const listRef = useListRef(null);
  const rowHeight = useDynamicRowHeight({ defaultRowHeight: 56 });
  const scrollFrameRef = useRef(0);
  const lastAnchorRef = useRef<{ id: string; offset: number } | null>(null);
  // While a restore (or its offset correction) is running, programmatic scroll events must not
  // overwrite the place that was just pinned by opening a detail view.
  const suppressSaveRef = useRef(true);
  const releaseSaveTimerRef = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [restoreNote, setRestoreNote] = useState<RestoreNote>({ kind: "idle" });
  const [savedKey, setSavedKey] = useState<string | null>(null);

  const rowKey = useCallback(
    (index: number, rowProps: LogRowProps) => rowProps.logs[index]?.id ?? index,
    []
  );

  const rowProps = useMemo<LogRowProps>(
    () => ({
      logs,
      onOpenLog: (log, rowElement) => {
        if (scrollFrameRef.current !== 0) {
          cancelAnimationFrame(scrollFrameRef.current);
          scrollFrameRef.current = 0;
        }
        const scroller = listRef.current?.element ?? null;
        const anchorOffset = scroller
          ? Math.max(
              0,
              rowElement.getBoundingClientRect().top -
                scroller.getBoundingClientRect().top
            )
          : 0;
        lastAnchorRef.current = { id: log.id, offset: anchorOffset };
        if (storage) {
          saveScrollPlace(storage, {
            scope,
            key: log.id,
            anchorOffset,
            ttlMs: DEFAULT_SCROLL_PLACE_TTL_MS
          });
        }
        setSavedKey(log.id);
        onOpenLog(log);
      }
    }),
    [logs, listRef, onOpenLog, scope, storage]
  );

  const persistAnchor = useCallback(
    (scroller: HTMLElement) => {
      const anchor = findAnchorRow(scroller);
      if (!anchor || anchor.id === "") {
        return;
      }
      lastAnchorRef.current = anchor;
      setSavedKey((previous) =>
        previous === anchor.id ? previous : anchor.id
      );
      if (storage) {
        saveScrollPlace(storage, {
          scope,
          key: anchor.id,
          anchorOffset: anchor.offset,
          ttlMs: DEFAULT_SCROLL_PLACE_TTL_MS
        });
      }
    },
    [scope, storage]
  );

  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      if (suppressSaveRef.current) {
        return;
      }
      const scroller = event.currentTarget;
      if (scrollFrameRef.current !== 0) {
        return;
      }
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = 0;
        persistAnchor(scroller);
      });
    },
    [persistAnchor]
  );

  // Restore the place for this scope as soon as the (remounted) list has its element.
  // The pane is remounted every time the detail view closes, so this is the "back to list" path;
  // a full page reload mounts it again and reads the same persisted record.
  useEffect(() => {
    let cancelled = false;
    let frame = 0;
    let cancelCorrection: (() => void) | undefined;
    suppressSaveRef.current = true;
    if (releaseSaveTimerRef.current) {
      window.clearTimeout(releaseSaveTimerRef.current);
      releaseSaveTimerRef.current = 0;
    }
    const releaseSave = () => {
      if (releaseSaveTimerRef.current) {
        window.clearTimeout(releaseSaveTimerRef.current);
      }
      releaseSaveTimerRef.current = window.setTimeout(() => {
        suppressSaveRef.current = false;
        releaseSaveTimerRef.current = 0;
      }, 350);
    };

    const restore = () => {
      if (cancelled) {
        return;
      }
      const scroller = listRef.current?.element ?? null;
      if (!scroller) {
        frame = requestAnimationFrame(restore);
        return;
      }
      const place = storage
        ? loadScrollPlace(storage, scope, Date.now())
        : null;
      if (!place) {
        setRestoreNote({ kind: "none" });
        releaseSave();
        return;
      }
      const keys = logs.map((log) => log.id);
      const index = findKeyIndex(keys, place.key);
      if (index === -1) {
        scroller.scrollTop = 0;
        listRef.current?.scrollToRow({ index: 0, align: "start" });
        setRestoreNote({ kind: "missing", key: String(place.key) });
        releaseSave();
        return;
      }
      listRef.current?.scrollToRow({ index, align: "start" });
      setRestoreNote({
        kind: "restored",
        key: String(place.key),
        offset: place.anchorOffset
      });
      cancelCorrection = correctAnchorOffset(
        scroller,
        String(place.key),
        place.anchorOffset,
        releaseSave
      );
    };

    frame = requestAnimationFrame(restore);

    const flush = () => {
      const anchor = lastAnchorRef.current;
      if (anchor && storage) {
        saveScrollPlace(storage, {
          scope: scopeRef.current,
          key: anchor.id,
          anchorOffset: anchor.offset,
          ttlMs: DEFAULT_SCROLL_PLACE_TTL_MS
        });
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flush();
      }
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (releaseSaveTimerRef.current) {
        window.clearTimeout(releaseSaveTimerRef.current);
        releaseSaveTimerRef.current = 0;
      }
      if (scrollFrameRef.current !== 0) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = 0;
      }
      cancelCorrection?.();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // Mount-only restoration; `logs`/`scope` are the context captured when this pane mounted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      style={{ fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif" }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          alignItems: "center",
          marginBottom: 12
        }}
      >
        <label
          style={{
            fontSize: 13,
            color: "#334155",
            display: "flex",
            alignItems: "center",
            gap: 6
          }}
        >
          级别
          <select
            data-testid="level-filter"
            value={filter.level}
            onChange={(event) =>
              onFilterChange({
                ...filter,
                level: event.target.value as LevelFilter
              })
            }
            style={{
              padding: "6px 8px",
              borderRadius: 6,
              border: "1px solid #cbd5e1",
              fontSize: 13
            }}
          >
            <option value="all">全部</option>
            <option value="info">信息</option>
            <option value="warn">警告</option>
            <option value="error">错误</option>
          </select>
        </label>
        <input
          data-testid="log-search"
          type="search"
          value={filter.query}
          placeholder="搜索流水号 / 对方 / 内容"
          onChange={(event) =>
            onFilterChange({ ...filter, query: event.target.value })
          }
          style={{
            flex: "1 1 220px",
            minWidth: 180,
            padding: "7px 10px",
            borderRadius: 6,
            border: "1px solid #cbd5e1",
            fontSize: 13
          }}
        />
        <button
          data-testid="prepend-btn"
          type="button"
          onClick={() => onPrepend(PREPEND_COUNT)}
          style={{
            padding: "7px 14px",
            borderRadius: 6,
            border: "1px solid #0f766e",
            background: "#0f766e",
            color: "#ffffff",
            fontSize: 13,
            cursor: "pointer"
          }}
        >
          模拟顶部插入 {PREPEND_COUNT} 条
        </button>
      </div>

      <div
        data-testid="restore-note"
        style={{
          fontSize: 12.5,
          color: "#334155",
          background: "#ecfeff",
          border: "1px solid #a5f3fc",
          borderRadius: 6,
          padding: "6px 10px",
          marginBottom: 8
        }}
      >
        {restoreNote.kind === "restored" && (
          <>
            已回到刚才核对的记录{" "}
            <strong data-testid="restored-key">{restoreNote.key}</strong>
            （位置已对齐）；顶部新日志会按记录 id 跟随。
          </>
        )}
        {restoreNote.kind === "missing" && (
          <>
            上次记录 <strong>{restoreNote.key}</strong>{" "}
            不在当前筛选结果中，已兜底回到列表顶部。
          </>
        )}
        {restoreNote.kind === "none" && (
          <>
            没有未过期的位置记录，从第一行开始。位置保留{" "}
            {Math.round(DEFAULT_SCROLL_PLACE_TTL_MS / 60_000)}{" "}
            分钟，过期自动清除。
          </>
        )}
        {restoreNote.kind === "idle" && <>正在恢复位置…</>}{" "}
        <span data-testid="saved-key" style={{ color: "#64748b" }}>
          {savedKey ? `当前锚点：${savedKey}` : "滚动时自动记录当前记录"}
        </span>
      </div>

      <List
        data-testid="log-list"
        listRef={listRef}
        rowComponent={LogRow}
        rowCount={logs.length}
        rowHeight={rowHeight}
        rowKey={rowKey}
        rowProps={rowProps}
        onScroll={handleScroll}
        overscanCount={8}
        style={{
          height: LIST_HEIGHT,
          width: "100%",
          border: "1px solid #cbd5e1",
          borderRadius: 8,
          background: "#ffffff"
        }}
      />
      <p style={{ fontSize: 12, color: "#64748b", margin: "8px 2px 0" }}>
        共 {logs.length.toLocaleString("zh-CN")}{" "}
        条流水（虚拟滚动）；点击任意一行查看详情，返回后仍停在该记录。
      </p>
    </div>
  );
}

function LogDetailPane({
  log,
  onBack
}: {
  log: PaymentLog;
  onBack: () => void;
}) {
  const rows: Array<[string, string]> = [
    ["流水号", log.id],
    ["对账参考号", log.reference],
    ["时间", formatTimestamp(log.createdAt)],
    ["级别", LEVEL_LABEL[log.level]],
    ["状态", STATUS_LABEL[log.status]],
    ["金额", formatAmount(log.amountCents)],
    ["渠道", log.channel],
    ["对方", log.counterparty],
    ["内容", log.message]
  ];
  return (
    <div
      data-testid="log-detail"
      data-log-id={log.id}
      style={{
        fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
        maxWidth: 720
      }}
    >
      <button
        data-testid="log-back"
        type="button"
        onClick={onBack}
        style={{
          marginBottom: 16,
          padding: "8px 16px",
          borderRadius: 6,
          border: "1px solid #0f766e",
          background: "#ffffff",
          color: "#0f766e",
          fontSize: 14,
          fontWeight: 600,
          cursor: "pointer"
        }}
      >
        ← 返回日志列表
      </button>
      <div
        style={{
          border: "1px solid #cbd5e1",
          borderRadius: 10,
          background: "#ffffff",
          overflow: "hidden",
          color: "#0f172a"
        }}
      >
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc"
          }}
        >
          <div style={{ fontSize: 18, fontWeight: 700 }}>支付流水详情</div>
          <div style={{ fontSize: 13, color: "#64748b", marginTop: 4 }}>
            {log.id}
          </div>
        </div>
        <dl style={{ margin: 0 }}>
          {rows.map(([label, value]) => (
            <div
              key={label}
              style={{
                display: "flex",
                gap: 16,
                padding: "12px 20px",
                borderBottom: "1px solid #f1f5f9",
                fontSize: 14
              }}
            >
              <dt style={{ width: 96, flex: "0 0 auto", color: "#64748b" }}>
                {label}
              </dt>
              <dd style={{ margin: 0, flex: 1, wordBreak: "break-word" }}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </div>
      <p style={{ fontSize: 12.5, color: "#64748b", marginTop: 12 }}>
        返回列表后会按流水号回到这一条，顶部新插入的日志不会让行号错位。
      </p>
    </div>
  );
}

export default function LogConsoleRoute() {
  const [logs, setLogs] = useState<readonly PaymentLog[]>(() =>
    createInitialLogs(INITIAL_LOG_COUNT)
  );
  const [filter, setFilter] = useState<FilterState>({
    level: "all",
    query: ""
  });
  const [selectedLog, setSelectedLog] = useState<PaymentLog | null>(null);
  const storageRef = useRef<ScrollPlaceStorage | null | undefined>(undefined);
  const prependSequenceRef = useRef(0);

  if (storageRef.current === undefined) {
    storageRef.current = getBrowserScrollPlaceStorage();
  }
  const storage = storageRef.current;

  const scope = useMemo(
    () => `payment-logs:${filter.level}:${filter.query.trim().toLowerCase()}`,
    [filter.level, filter.query]
  );
  const visibleLogs = useMemo(() => filterLogs(logs, filter), [logs, filter]);

  const prependLogs = useCallback((count: number) => {
    const safeCount = Math.min(500, Math.max(1, Math.floor(count)));
    prependSequenceRef.current += 1;
    const sequence = prependSequenceRef.current;
    setLogs((previous) => [
      ...createPrependedLogs(safeCount, sequence),
      ...previous
    ]);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(
      () => prependLogs(PREPEND_COUNT),
      PREPEND_INTERVAL_MS
    );
    const onPrependEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ count?: number }>).detail;
      prependLogs(detail?.count ?? PREPEND_COUNT);
    };
    window.addEventListener("log-console:prepend", onPrependEvent);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("log-console:prepend", onPrependEvent);
    };
  }, [prependLogs]);

  return (
    <div style={{ padding: "8px 4px 32px" }}>
      <div style={{ marginBottom: 16 }}>
        <h2 style={{ fontSize: 22, margin: "0 0 6px", color: "#0f172a" }}>
          支付流水日志 · 滚动位置保持
        </h2>
        <p
          style={{
            fontSize: 13.5,
            color: "#475569",
            margin: 0,
            maxWidth: 760,
            lineHeight: 1.6
          }}
        >
          三万多条流水虚拟滚动。刷到中间某条点开详情、浏览器回退或刷新后，列表会按流水稳定
          id
          回到同一条记录；顶部每分钟插入新日志时锚定同一条；筛选变短或记录消失时兜底回到顶部，
          位置记录超过存活期自动失效。
        </p>
      </div>

      {selectedLog ? (
        <LogDetailPane log={selectedLog} onBack={() => setSelectedLog(null)} />
      ) : (
        <LogListPane
          logs={visibleLogs}
          filter={filter}
          scope={scope}
          storage={storage}
          onFilterChange={setFilter}
          onPrepend={prependLogs}
          onOpenLog={setSelectedLog}
        />
      )}
    </div>
  );
}
