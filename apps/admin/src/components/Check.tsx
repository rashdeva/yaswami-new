// Чекбокс выбора строк. Чекбокса shadcn в админке нет — нативный; он же `input`, поэтому клавиши ленты (useInboxKeys) его не трогают.
export const Check = ({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) => (
  <input type="checkbox" aria-label={label} className="size-5 accent-primary" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
);
