// Чекбокс выбора строк. Чекбокса shadcn в админке нет — нативный; он же `input`, поэтому клавиши ленты (useInboxKeys) его не трогают.
import { cn } from '@/lib/utils';

/** `className` — только размер: в карточках телефона чекбокс крупнее, под палец. */
export const Check = ({ label, checked, disabled, onChange, className }: { label: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; className?: string }) => (
  <input type="checkbox" aria-label={label} className={cn('size-4 accent-primary', className)} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
);
