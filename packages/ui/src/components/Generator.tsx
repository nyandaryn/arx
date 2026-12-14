import { DEFAULT_PASSWORD_OPTIONS, generatePassword, PASSWORD_LENGTH, type PasswordOptions } from '@arx/core';
import { Copy, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Button, Checkbox, Modal, StrengthMeter, useCopy } from './primitives.tsx';

const STORAGE_KEY = 'arx.generator';

function loadOptions(): PasswordOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    return saved ? { ...DEFAULT_PASSWORD_OPTIONS, ...saved } : DEFAULT_PASSWORD_OPTIONS;
  } catch {
    return DEFAULT_PASSWORD_OPTIONS;
  }
}

function saveOptions(options: PasswordOptions) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(options));
  } catch {
    // Options are a convenience; losing them is fine.
  }
}

export function GeneratorPanel(props: { onUse?: (password: string) => void }) {
  const [options, setOptions] = useState(loadOptions);
  const [password, setPassword] = useState(() => generatePassword(loadOptions()));
  const copy = useCopy();

  const update = (patch: Partial<PasswordOptions>) => {
    const next = { ...options, ...patch };
    if (!next.lowercase && !next.uppercase && !next.digits && !next.symbols) next.lowercase = true;
    setOptions(next);
    saveOptions(next);
    setPassword(generatePassword(next));
  };

  return (
    <div className="stack">
      <div className="generator-out" aria-live="polite">
        {password}
      </div>
      <StrengthMeter password={password} />
      <div className="row-flex">
        <Button icon={<RefreshCw size={15} />} onClick={() => setPassword(generatePassword(options))}>
          Ещё
        </Button>
        <Button icon={<Copy size={15} />} onClick={() => copy(password, 'Пароль')}>
          Копировать
        </Button>
        <span className="spacer" />
        {props.onUse && (
          <Button variant="primary" onClick={() => props.onUse?.(password)}>
            Использовать
          </Button>
        )}
      </div>
      <div className="field">
        <label htmlFor="gen-length">Длина: {options.length}</label>
        <input
          id="gen-length"
          className="range"
          type="range"
          min={PASSWORD_LENGTH.min}
          max={64}
          value={options.length}
          onChange={(e) => update({ length: Number(e.target.value) })}
        />
      </div>
      <div className="stack-sm">
        <Checkbox checked={options.uppercase} onChange={(v) => update({ uppercase: v })}>
          Заглавные буквы A–Z
        </Checkbox>
        <Checkbox checked={options.lowercase} onChange={(v) => update({ lowercase: v })}>
          Строчные буквы a–z
        </Checkbox>
        <Checkbox checked={options.digits} onChange={(v) => update({ digits: v })}>
          Цифры 0–9
        </Checkbox>
        <Checkbox checked={options.symbols} onChange={(v) => update({ symbols: v })}>
          Символы !@#$%
        </Checkbox>
        <Checkbox checked={options.avoidAmbiguous} onChange={(v) => update({ avoidAmbiguous: v })}>
          Без похожих символов (I, l, 1, O, 0)
        </Checkbox>
      </div>
    </div>
  );
}

export function GeneratorModal(props: { onUse: (password: string) => void; onClose: () => void }) {
  return (
    <Modal title="Генератор паролей" onClose={props.onClose}>
      <GeneratorPanel
        onUse={(p) => {
          props.onUse(p);
          props.onClose();
        }}
      />
    </Modal>
  );
}
