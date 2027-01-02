// 顶栏「后台任务」徽标 + 下拉面板：轮询 /api/jobs 展示 Agent 起的后台进程，
// 跑完时窗口不在前台就弹系统通知。浮层通过 portal 挂到 body 并做视口边界夹紧，
// 避免被 .chat-col 的 overflow:hidden 或侧栏遮挡裁切。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Folder, Loader2, Square, X } from 'lucide-react';
import { getBackgroundJobs, killBackgroundJob, notifyBackground, type BgJobView } from '../api/client';
import { computeBgPopoverPos, getBgChipMeta, shortJobCwd, type BgPopoverPos } from '../lib/background-tasks';

const POLL_MS = 2500;
const KEEP_MS = 10 * 60 * 1000; // 已结束的任务在面板保留 10 分钟，之后不再展示

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function statusText(j: BgJobView): string {
  if (j.status === 'running') return '运行中';
  if (j.status === 'killed') return '已终止';
  return j.exitCode === 0 ? '已完成' : `失败 (exit=${j.exitCode ?? '?'})`;
}

/** 单个任务的状态圆形图标 */
function JobState({ j }: { j: BgJobView }) {
  if (j.status === 'running') return <span className="bgtask-state running"><Loader2 size={12} /></span>;
  const ok = j.status === 'exited' && j.exitCode === 0;
  if (ok) return <span className="bgtask-state ok"><Check size={12} /></span>;
  return <span className="bgtask-state fail"><X size={12} /></span>;
}

function ExitTag({ j }: { j: BgJobView }) {
  if (j.status === 'running') return <span className="bgtask-exit running">运行中</span>;
  const ok = j.status === 'exited' && j.exitCode === 0;
  return (
    <span className={'bgtask-exit ' + (ok ? 'ok' : 'fail')}>
      {j.status === 'killed' ? '已终止' : `exit=${j.exitCode ?? '?'}`}
    </span>
  );
}

export default function BackgroundTasks() {
  const [jobs, setJobs] = useState<BgJobView[]>([]);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<'all' | 'running' | 'done'>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const [killingIds, setKillingIds] = useState<Set<string>>(() => new Set());
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [pos, setPos] = useState<BgPopoverPos | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const prevStatus = useRef<Map<string, string>>(new Map());

  const refresh = useCallback(async () => {
    const list = await getBackgroundJobs();
    // running → 结束的瞬间：窗口不在前台才弹系统通知（在前台的话用户自己看得见）
    for (const j of list) {
      const before = prevStatus.current.get(j.id);
      prevStatus.current.set(j.id, j.status);
      if (before === 'running' && j.status !== 'running' && document.hidden) {
        const ok = j.status === 'exited' && j.exitCode === 0;
        const tail = j.cmd.replace(/\s+/g, ' ').slice(0, 80);
        void notifyBackground(ok ? `后台任务完成：${tail}` : `后台任务失败（${j.status === 'killed' ? '已终止' : `exit=${j.exitCode}`}）：${tail}`)
          .catch(() => {});
      }
    }
    setJobs(list);
  }, []);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (!alive) return;
      await refresh();
    };
    void tick();
    const t = setInterval(() => { void tick(); }, POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [refresh]);

  const updatePos = useCallback(() => {
    if (!wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    setPos(computeBgPopoverPos(
      { left: rect.left, bottom: rect.bottom },
      { width: window.innerWidth, height: window.innerHeight },
    ));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    const onRelayout = () => updatePos();
    window.addEventListener('resize', onRelayout);
    window.addEventListener('scroll', onRelayout, true);
    return () => {
      window.removeEventListener('resize', onRelayout);
      window.removeEventListener('scroll', onRelayout, true);
    };
  }, [open, updatePos, jobs.length]);

  // 点外面或按 Esc 收起
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const now = Date.now();
  // 只展示在跑的 + 刚结束不久且未手动清空的；跑完太久的历史任务不占面板
  const visible = jobs
    .filter((j) => !dismissedIds.has(j.id) && (j.status === 'running' || (j.endedAt && now - j.endedAt < KEEP_MS)))
    .sort((a, b) => {
      const ra = a.status === 'running' ? 0 : 1;
      const rb = b.status === 'running' ? 0 : 1;
      if (ra !== rb) return ra - rb;                  // 在跑的排前面
      if (ra === 0) return a.startedAt - b.startedAt; // 在跑的按启动顺序
      return (b.endedAt || 0) - (a.endedAt || 0);     // 结束的按完成时间倒序
    });

  const runningJobs = visible.filter((j) => j.status === 'running');
  const doneJobs = visible.filter((j) => j.status !== 'running');
  const runningCount = runningJobs.length;
  const doneCount = doneJobs.length;
  const chip = getBgChipMeta(visible);
  const shown = visible.filter((j) => filter === 'all' || (filter === 'running' ? j.status === 'running' : j.status !== 'running'));

  const handleKill = (id: string) => {
    setKillingIds((prev) => new Set(prev).add(id));
    void killBackgroundJob(id)
      .then(() => refresh())
      .finally(() => {
        setKillingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      });
  };

  const handleClearDone = () => {
    const ids = doneJobs.map((j) => j.id);
    if (!ids.length) return;
    setDismissedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    if (openId && ids.includes(openId)) setOpenId(null);
    if (runningCount === 0) setOpen(false);
  };

  const renderRow = (j: BgJobView) => {
    const isExpanded = openId === j.id;
    const isKilling = killingIds.has(j.id);
    const dur = fmtDur((j.endedAt || now) - j.startedAt);
    const cwdName = shortJobCwd(j.cwd);
    return (
      <div className={'bgtask-item' + (isExpanded ? ' expanded' : '')} key={j.id}>
        <button
          type="button"
          className="bgtask-row"
          aria-expanded={isExpanded}
          onClick={() => setOpenId(isExpanded ? null : j.id)}
        >
          <JobState j={j} />
          <div className="bgtask-main">
            <span className="bgtask-cmd" title={j.cmd}>{j.cmd}</span>
            <span className="bgtask-meta">
              <ExitTag j={j} />
              {j.daemon && <span className="bgtask-tag">常驻</span>}
              <span className="bgtask-dur">{dur}</span>
              {cwdName && (
                <span className="bgtask-cwd" title={j.cwd}>
                  <Folder size={11} />
                  <span>{cwdName}</span>
                </span>
              )}
            </span>
          </div>
          <span className="bgtask-actions">
            {j.status === 'running' && (
              <span
                role="button"
                tabIndex={0}
                className={'bgtask-kill' + (isKilling ? ' disabled' : '')}
                title="终止任务"
                aria-label="终止任务"
                onClick={(e) => {
                  e.stopPropagation();
                  if (!isKilling) handleKill(j.id);
                }}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !isKilling) {
                    e.preventDefault();
                    e.stopPropagation();
                    handleKill(j.id);
                  }
                }}
              >
                <Square size={10} fill="currentColor" />
              </span>
            )}
            <ChevronDown size={14} className={'bgtask-chevron' + (isExpanded ? ' open' : '')} />
          </span>
        </button>
        {isExpanded && (
          <div className="bgtask-detail">
            <div className="bgtask-kv"><span>命令</span><code>{j.cmd}</code></div>
            <div className="bgtask-kv"><span>目录</span><code>{j.cwd}</code></div>
            <div className="bgtask-kv">
              <span>状态</span>
              <span>{statusText(j)}{j.daemon ? ' · 常驻服务' : ''}</span>
            </div>
            <div className="bgtask-kv"><span>耗时</span><span>{dur}</span></div>
          </div>
        )}
      </div>
    );
  };

  if (!visible.length) return null;

  return (
    <div className="bgtasks-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`bgtasks-chip tone-${chip.tone}${open ? ' active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title="查看后台任务"
      >
        {chip.tone === 'running' && <span className="bgtasks-spin"><Loader2 size={12} /></span>}
        {chip.tone === 'ok' && <Check size={12} className="bgtasks-chip-icon" />}
        {chip.tone === 'fail' && <X size={12} className="bgtasks-chip-icon" />}
        <span>{chip.label}</span>
      </button>
      {open && pos && createPortal(
        <div
          ref={menuRef}
          className="bgtasks-menu"
          role="dialog"
          aria-label="后台任务"
          style={{
            top: pos.top,
            left: pos.left,
            width: pos.width,
            maxHeight: pos.maxHeight,
          }}
        >
          <div className="bgtasks-head">
            <div className="bgtasks-head-left">
              <span className="bgtasks-title">后台任务</span>
              <span className="bgtasks-summary">
                {runningCount > 0
                  ? `${runningCount} 运行中${doneCount > 0 ? ` · ${doneCount} 已结束` : ''}`
                  : '全部已结束'}
              </span>
            </div>
            {doneCount > 0 && (
              <button type="button" className="bgtasks-clear" onClick={handleClearDone}>
                清空已结束
              </button>
            )}
          </div>
          <div className="bgtasks-filter" role="tablist" aria-label="筛选后台任务">
            {([
              ['all', '全部', visible.length],
              ['running', '运行中', runningCount],
              ['done', '已结束', doneCount],
            ] as const).map(([v, label, count]) => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={filter === v}
                className={filter === v ? 'active' : ''}
                onClick={() => setFilter(v)}
              >
                <span>{label}</span>
                <span className="bgtasks-count">{count}</span>
              </button>
            ))}
          </div>
          <div className="bgtasks-list">
            {filter !== 'done' && shown.some((j) => j.status === 'running') && (
              <>
                {filter === 'all' && doneCount > 0 && <div className="bgtasks-section">运行中</div>}
                {shown.filter((j) => j.status === 'running').map(renderRow)}
              </>
            )}
            {filter !== 'running' && shown.some((j) => j.status !== 'running') && (
              <>
                {filter === 'all' && runningCount > 0 && <div className="bgtasks-section">最近结束</div>}
                {shown.filter((j) => j.status !== 'running').map(renderRow)}
              </>
            )}
            {!shown.length && <div className="bgtasks-empty">没有符合条件的任务</div>}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
