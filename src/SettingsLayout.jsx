import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Bell, CircleArrowUp, CloudSun, Download, Laptop, Plug, Sun } from 'lucide-react';
import { useI18n } from './i18n.jsx';
import './settings-layout.css';

const categories = [
  { id: 'updates', Icon: CircleArrowUp, label: ['版本与更新', 'Version & updates'] },
  { id: 'appearance', Icon: Sun, label: ['外观与亮度', 'Look & brightness'] },
  { id: 'weather', Icon: CloudSun, label: ['天气与光照', 'Weather & daylight'] },
  { id: 'system', Icon: Laptop, label: ['语言与系统', 'Language & system'] },
  { id: 'reminders', Icon: Bell, label: ['提醒', 'Reminders'] },
  { id: 'connections', Icon: Plug, label: ['AI 连接', 'AI connections'] },
  { id: 'data', Icon: Download, label: ['数据与备份', 'Data & backup'] },
];
const scrollBehavior = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
  || document.visibilityState === 'hidden' || document.documentElement.dataset.glassMotion === 'off' ? 'auto' : 'smooth';

export function SettingsGroup({ id, children }) {
  const { t } = useI18n();
  return <div className="settings-group" data-settings-group={id} role="group" tabIndex={-1}
    aria-label={t(...categories.find(category => category.id === id).label)}>{children}</div>;
}

/** Every group stays in one scrolling page; the fixed entries jump to a group and follow the scroll position. */
export default function SettingsLayout({ section = 'updates', updateReady = false, children }) {
  const { t } = useI18n();
  const navRef = useRef(null);
  const bodyRef = useRef(null);
  const destination = useRef(null);
  const [active, setActive] = useState(section);
  const findGroup = id => bodyRef.current.querySelector(`[data-settings-group="${id}"]`);

  function jump(id, behavior) {
    const body = bodyRef.current, group = findGroup(id);
    const top = Math.min(group.offsetTop + group.clientTop, body.scrollHeight - body.clientHeight);
    setActive(id);
    if (Math.abs(top - body.scrollTop) < 2) return;
    destination.current = top;
    body.scrollTo({ top, behavior });
  }
  function follow() {
    const body = bodyRef.current;
    const remaining = body.scrollHeight - body.clientHeight - body.scrollTop;
    // The reading line slides down over the last screen, so the short closing groups are reached too.
    const line = body.scrollTop + Math.max(48, body.clientHeight - remaining);
    const reached = categories.filter(({ id }) => findGroup(id).offsetTop <= line);
    setActive(reached.at(-1).id);
  }
  // Open on the requested group before the first paint.
  useLayoutEffect(() => jump(section, 'auto'), []);
  useEffect(() => {
    const nav = navRef.current, entry = nav.querySelector('[aria-current]');
    nav.scrollTo({ left: entry.offsetLeft - (nav.clientWidth - entry.offsetWidth) / 2,
      top: entry.offsetTop - (nav.clientHeight - entry.offsetHeight) / 2, behavior: scrollBehavior() });
  }, [active]);

  return <div className="settings-layout">
    <nav ref={navRef} className="settings-nav" aria-label={t('设置分类', 'Settings categories')}>
      {categories.map(({ id, Icon, label }) => {
        const marked = id === 'updates' && updateReady;
        return <button key={id} type="button" data-settings-nav={id} aria-current={active === id ? 'true' : undefined}
          data-modal-autofocus={id === section ? '' : undefined}
          onClick={event => {
            jump(id, scrollBehavior());
            // From the keyboard, the next Tab continues inside the chosen group.
            if (event.detail === 0) findGroup(id).focus({ preventScroll: true });
          }}>
          <Icon size={17} /><span>{t(...label)}</span>
          {marked && <><i className="settings-nav-dot" aria-hidden="true" /><span className="update-sr-only">{t('有可用更新', 'Update available')}</span></>}
        </button>;
      })}
    </nav>
    <div ref={bodyRef} className="modal-body settings-body"
      onScroll={() => { if (destination.current === null) follow(); }}
      onScrollEnd={() => {
        const interrupted = destination.current !== null && Math.abs(bodyRef.current.scrollTop - destination.current) > 2;
        destination.current = null;
        if (interrupted) follow();
      }}>{children}</div>
  </div>;
}
