import { useId } from 'react';
import { RotateCcw, Sun } from 'lucide-react';
import { useI18n } from './i18n.jsx';
import { DEFAULT_SUN_BRIGHTNESS } from './sun-brightness.js';
import './sun-brightness.css';

export default function SunBrightness({ brightness, onChange, onReset }) {
  const id = useId();
  const { t } = useI18n();
  return (
    <section className="sun-settings" data-testid="sun-settings">
      <div className="sun-preview" aria-hidden="true">
        <div className="sun-preview-position"><div className="sun-preview-halo" /><div className="sun-preview-disc" /><div className="sun-preview-rays"><i /><i /></div></div>
        <span>{t('日间预览', 'Day preview')}</span>
      </div>
      <div className="sun-control">
        <div className="sun-control-heading">
          <h3><Sun size={17} /><label htmlFor={id}>{t('太阳亮度', 'Sun brightness')}</label></h3>
          <output htmlFor={id}>{brightness}%</output>
        </div>
        <input id={id} data-sun-brightness type="range" min="0" max="100" step="1" value={brightness}
          aria-describedby={`${id}-note`} aria-valuetext={brightness ? `${brightness}%` : t('0%，太阳已隐藏', '0%, sun hidden')}
          onChange={event => onChange(Number(event.target.value))} />
        <div className="sun-control-foot">
          <p id={`${id}-note`}>{t('只调节太阳本身，0% 时隐藏。', 'Changes only the sun. 0% hides it.')}</p>
          <button type="button" className="secondary" data-sun-reset onClick={onReset}>
            <RotateCcw size={14} />{t(`恢复 ${DEFAULT_SUN_BRIGHTNESS}%`, `Reset to ${DEFAULT_SUN_BRIGHTNESS}%`)}
          </button>
        </div>
      </div>
    </section>
  );
}
