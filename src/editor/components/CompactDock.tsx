import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { defineMessages, t } from '../../core/i18n'
import type { EditorController } from '../controller'
import { dockPanelTitle, type DockPanelId } from '../dockLayout'
import type { EditorState, EditorStore } from '../store/store'
import { ProblemRows, useProblemsReport } from './ProblemsPanel'
import { MaximizeIcon, OverflowIcon, RestoreIcon } from './toolbarIcons'

const M = defineMessages('compactDock', {
  more: 'More panels',
  maximize: 'Maximize panel',
  restore: 'Restore panel',
})

const icons: Record<DockPanelId, string> = {
  tree: 'M4 5h12M4 10h12M4 15h12',
  catalog: 'M3 3h5v5H3zM12 3h5v5h-5zM3 12h5v5H3zM12 12h5v5h-5z',
  inspector: 'M3 6h4m3 0h7M3 14h8m3 0h3M7 4h3v4H7zM11 12h3v4h-3z',
  st: 'M5 5h10v10H5zM8 2v3m4-3v3M8 15v3m4-3v3M2 8h3m-3 4h3m10-4h3m-3 4h3',
  problems: 'M10 3 2 17h16zM10 8v3m0 3v.1',
  watch: 'M1 10Q10 -3 19 10Q10 23 1 10ZM13 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  history: 'M3 9a7 7 0 1 1 2 6M3 4v5h5m2-3v5l3 2',
  lesson: 'M10 5Q6 3 2 4v12q4-1 8 1 4-2 8-1V4q-4-1-8 1v12',
}

interface Props {
  store: EditorStore
  state: EditorState
  controller: EditorController | null
  active: DockPanelId | null
  maximized: boolean
  showPlc: boolean
  showLesson: boolean
  select: (panel: DockPanelId | null, maximize?: boolean) => void
  renderPanel: (panel: DockPanelId) => ReactNode
}

export function CompactDock({ active, maximized, showPlc, showLesson, select, renderPanel, ...props }: Props) {
  const report = useProblemsReport(props, active !== 'problems')
  const count = report ? report.errors + report.warnings : 0
  const bar = useRef<HTMLElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const [capacity, setCapacity] = useState(5)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      // Reserve the two controls even when closed so opening a tab keeps it under the pointer.
      setCapacity(Math.max(1, Math.floor((entry.contentRect.width - 76) / 96)))
    })
    observer.observe(bar.current!)
    return () => observer.disconnect()
  }, [])

  const panels = (Object.keys(icons) as DockPanelId[]).filter(id =>
    (id !== 'st' || showPlc) && (id !== 'lesson' || showLesson))
  const visible = panels.slice(0, capacity)
  if (active && !visible.includes(active)) visible[visible.length - 1] = active
  const overflow = panels.filter(id => !visible.includes(id))
  const tab = (id: DockPanelId) => (
    <button key={id} data-dock-tab={id} title={dockPanelTitle(id)} aria-pressed={id === active}
      onClick={e => {
        menu.current?.hidePopover()
        if (e.detail === 2) select(id, true)
        else select(id === active ? null : id)
      }}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d={icons[id]} /></svg>
      <span>{dockPanelTitle(id)}</span>
      {id === 'problems' && count > 0 && <b>{count}</b>}
    </button>
  )
  const side = !maximized && (active === 'tree' || active === 'inspector')
  return <>
    {active && <div className={side ? 'compact-side' : 'compact-panel dock-slot'} data-panel={active} data-expanded={maximized}>
      <div className="dock-slot-content">
        {active === 'problems' ? <ProblemRows {...props} report={report} /> : renderPanel(active)}
      </div>
    </div>}
    <nav className="compact-tabs" ref={bar}>
      {visible.map(tab)}
      {overflow.length > 0 && <>
        <button popoverTarget={menuId} title={t(M.more)} aria-label={t(M.more)}><OverflowIcon /></button>
        <div className="compact-more" popover="auto" id={menuId} ref={menu}>{overflow.map(tab)}</div>
      </>}
      {active && <button className="compact-expand" title={t(maximized ? M.restore : M.maximize)}
        aria-label={t(maximized ? M.restore : M.maximize)} onClick={() => select(active, !maximized)}>
        {maximized ? <RestoreIcon /> : <MaximizeIcon />}
      </button>}
    </nav>
  </>
}
